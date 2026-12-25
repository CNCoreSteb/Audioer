"""内置 llama-server 进程托管。

- 按需启动：翻译用到内置模型时（ensure）才启动；同一时间只运行一个模型，换模型即重启进程。
- 空闲休眠交给 llama-server 自带的 --sleep-idle-seconds：休眠时释放显存，下次请求自动重新加载（2B 约 1 秒）。
- 只监听 127.0.0.1，并要求 API Key：
  - 默认随机端口 + 每次启动随机生成的 Key，只供本后端使用；
  - 用户开启“允许其他程序使用”后改为固定端口 + 持久保存的 Key，界面显示地址与 Key 供复制；
    此时后端启动时会自动加载上次使用的模型。仍只限本机访问，不对局域网开放。
- 进程加入“关闭即结束”的作业对象（process.py），后端崩溃时不会残留占用显存。
- 显存：放到 GPU 的层数交给 llama.cpp 按空闲显存决定（-ngl auto + 默认开启的 --fit）。写死全部放进显存时，
  一旦显存被其他程序占用，Windows 显卡驱动会把放不下的部分挪到共享的系统内存，预热慢到启动超时；
  自动决定后放不下的层留在 CPU 上运行（变慢但可用）。启动前检查空闲显存，不足时经 low_vram 提示界面。
- 进程输出（含加载失败的原因）写入 <数据目录>/logs/llama-server.log，启动失败时取末尾几行作为错误信息。
- 配置（空闲时间、开放设置、Key、上次使用的模型）保存在 <数据目录>/llm.json。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import secrets
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import IO, AsyncIterator, Callable, Coroutine

import httpx

from ..schemas import LlmServerConfig, LlmServerInfo, LowVram
from .process import KillOnCloseJob
from .runtime import LlamaRuntime, cuda_library_dirs

log = logging.getLogger(__name__)

CTX_SIZE = 4096  # 共享 KV 缓存的总上下文；单句翻译 + 前文远小于此
PARALLEL = 4  # 并发槽位：文件任务翻译同时 3 个请求，另留 1 个给实时翻译
STARTUP_TIMEOUT = 180.0  # 首次从机械硬盘加载大模型可能较慢
HEALTH_POLL = 0.25
WATCH_INTERVAL = 1.0
LOG_TAIL_LINES = 6
REMOVE_WAIT = 20.0  # 删除模型时最多等进行中的翻译请求多久：与内置翻译单次请求的超时相同
# 除权重外运行时还要的显存：KV 缓存、循环状态、计算缓冲与 CUDA 上下文
# （Index-Translate 9B 在上面的上下文与槽位设置下实测约 450 MB，取整）
RUNTIME_OVERHEAD_MB = 512
# llama.cpp --fit 默认在每张显卡上留出的余量（llama-server --help 的 --fit-target）：空闲显存少于
# 模型所需 + 余量时，它会把部分层留在 CPU 上
FIT_MARGIN_MB = 1024


class LlmServerError(RuntimeError):
    pass


class LlmStoppedError(LlmServerError):
    """启动被用户打断（停止服务、删除该模型），不是启动失败。"""

    def __init__(self) -> None:
        super().__init__("翻译模型已被停止")


def cuda_free_mb() -> int | None:
    """第一张显卡当前的空闲显存（MB）；没有可用的 CUDA 时为 None。"""
    try:
        import torch

        if not torch.cuda.is_available():
            return None
        free, _total = torch.cuda.mem_get_info()
        return int(free // 2**20)
    except Exception:  # noqa: BLE001 - 查询失败只是不做检查
        return None


@dataclass(frozen=True)
class ServedModel:
    """可由内置服务运行的模型（精选或导入）。"""

    id: str
    path: Path
    profile: str


@dataclass(frozen=True)
class Endpoint:
    base_url: str  # http://127.0.0.1:<port>/v1
    api_key: str
    model: str  # 请求中使用的模型名（启动时的 --alias）
    profile: str  # 该模型绑定的翻译档案


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class LlamaServer:
    def __init__(
        self,
        runtime: LlamaRuntime,
        resolve_model: Callable[[str], ServedModel],
        data_dir: Path,
        on_change: Callable[[], None],
        *,
        command: Callable[[], list[str]] | None = None,  # 测试注入：替代 llama-server.exe 的命令
        startup_timeout: float = STARTUP_TIMEOUT,
        free_vram_mb: Callable[[], int | None] = cuda_free_mb,  # 测试注入：空闲显存
    ) -> None:
        self._runtime = runtime
        self._resolve = resolve_model
        self._config_file = data_dir / "llm.json"
        self._log_file = data_dir / "logs" / "llama-server.log"
        self._on_change = on_change
        self._command = command
        self._startup_timeout = startup_timeout
        self._free_vram_mb = free_vram_mb
        self._low_vram: LowVram | None = None  # 本次启动时空闲显存不足
        self._free_at_start: int | None = None  # 本次启动时的空闲显存（MB），启动超时的提示用

        self._config = LlmServerConfig()
        self._api_key = ""  # 开放模式下持久保存的 Key
        self._last_model: str | None = None
        self._load_config()

        self._proc: subprocess.Popen | None = None
        self._log_handle = None
        self._model_id: str | None = None
        self._endpoint: Endpoint | None = None
        self._status = "stopped"
        self._error: str | None = None
        self._lock = asyncio.Lock()
        self._abort = asyncio.Event()  # 见 _abort_starts
        self._leases = 0  # 正在使用当前服务的翻译请求数（见 lease）
        self._unused = asyncio.Event()
        self._unused.set()
        self._watcher: asyncio.Task | None = None
        self._job = KillOnCloseJob()

    # ------------------------------------------------------------ 配置

    def _load_config(self) -> None:
        try:
            data = json.loads(self._config_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        try:
            self._config = LlmServerConfig.model_validate(data.get("config", {}))
        except ValueError:
            log.warning("llm.json 中的服务设置无效，已使用默认值")
        self._api_key = str(data.get("apiKey") or "")
        self._last_model = data.get("lastModelId") or None

    def _save_config(self) -> None:
        self._config_file.parent.mkdir(parents=True, exist_ok=True)
        data = {"config": self._config.dump(), "apiKey": self._api_key, "lastModelId": self._last_model}
        tmp = self._config_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self._config_file)

    @property
    def config(self) -> LlmServerConfig:
        return self._config

    async def update_config(self, idle_seconds: int | None, expose: bool | None, port: int | None) -> None:
        """修改服务设置；运行中则用新设置重启（端口、Key、空闲时间都只在启动时生效）。"""
        abort = self._abort
        async with self._lock:
            patch = {k: v for k, v in (("idle_seconds", idle_seconds), ("expose", expose), ("port", port)) if v is not None}
            new = self._config.model_copy(update=patch)
            if new.expose and not self._api_key:
                self._api_key = secrets.token_urlsafe(24)
            changed = new != self._config
            self._config = new
            self._save_config()
            if changed and self._running() and self._model_id is not None:
                try:
                    await self._start_locked(self._model_id, abort)
                except LlmServerError:
                    pass  # 设置已保存；重启失败的原因体现在服务状态里（如端口被占用）
        self._on_change()

    # ------------------------------------------------------------ 状态

    def _running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None and self._status == "running"

    @property
    def model_id(self) -> str | None:
        return self._model_id

    def info(self) -> LlmServerInfo:
        exposed = self._config.expose
        return LlmServerInfo(
            status=self._status,  # type: ignore[arg-type]
            model_id=self._model_id,
            error=self._error,
            config=self._config,
            base_url=f"http://127.0.0.1:{self._config.port}/v1" if exposed else None,
            api_key=self._api_key if exposed else None,
            low_vram=self._low_vram if self._status in ("starting", "running") else None,
        )

    def check(self, model_id: str) -> ServedModel:
        """确认模型可以运行（推理程序已安装、模型已安装），否则抛出 LlmServerError（中文原因）。"""
        if self._command is None and self._runtime.executable() is None:
            info = self._runtime.info()
            if info.status == "installing":
                raise LlmServerError("内置推理程序正在安装，完成后即可使用")
            raise LlmServerError(info.unavailable_reason or "内置推理程序未安装，请在“模型”页面安装")
        try:
            return self._resolve(model_id)
        except KeyError:
            raise LlmServerError(f"未知的翻译模型：{model_id}") from None
        except ValueError as exc:
            raise LlmServerError(str(exc)) from None

    # ------------------------------------------------------------ 启停

    def _abort_starts(self) -> None:
        """让此刻之前发出的启动请求都作废：正在加载的立即中止，等锁的轮到时不再启动。

        加载期间一直持有锁（最长 STARTUP_TIMEOUT），停止不能只排队等锁。每个请求在等锁之前取得当时的 _abort，
        这里只发信号；进程与状态仍然只在持有锁时修改。
        """
        self._abort.set()
        self._abort = asyncio.Event()

    async def _unless_aborted(self, work: Coroutine, abort: asyncio.Event) -> None:
        """等待启动过程中的一步，被 _abort_starts 打断时抛出 LlmStoppedError（不会取消调用方自己的协程）。"""
        tasks = [asyncio.create_task(work), asyncio.create_task(abort.wait())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            if abort.is_set():  # 与“刚好加载完”同时发生时以停止为准
                raise LlmStoppedError
            await tasks[0]
        finally:
            for t in tasks:
                if not t.cancel() and not t.cancelled():
                    t.exception()  # 已结束的任务：取走异常，避免“从未取回”的警告

    async def ensure(self, model_id: str) -> Endpoint:
        """确保服务以指定模型运行，返回访问地址。首次调用会启动进程并等待模型加载完成。"""
        abort = self._abort
        async with self._lock:
            if self._running() and self._model_id == model_id and self._endpoint is not None:
                return self._endpoint
            await self._start_locked(model_id, abort)
            assert self._endpoint is not None
            return self._endpoint

    async def start(self, model_id: str) -> None:
        await self.ensure(model_id)

    @contextlib.asynccontextmanager
    async def lease(self, model_id: str) -> AsyncIterator[Endpoint]:
        """在一次翻译请求期间使用服务（没有以该模型运行时先启动）。

        同一时间只运行一个模型：两处使用不同模型时（如文件翻译用 9B、实时翻译用 2B），切换前等正在进行的
        请求结束，避免互相结束对方的进程导致请求失败。来回切换仍会反复加载模型，只保证结果正确；
        因此请求另一个模型时也不打断正在进行的加载，否则两边会不断互相打断，谁都用不上。
        """
        abort = self._abort
        async with self._lock:
            if not (self._running() and self._model_id == model_id and self._endpoint is not None):
                await self._start_locked(model_id, abort)
            assert self._endpoint is not None
            endpoint = self._endpoint
            # 仍持有锁：从取得地址到计数之间服务不会被切换
            self._leases += 1
            self._unused.clear()
        try:
            yield endpoint
        finally:
            self._leases -= 1
            if self._leases == 0:
                self._unused.set()

    async def _start_locked(self, model_id: str, abort: asyncio.Event) -> None:
        if abort.is_set():  # 等锁期间用户点了停止
            raise LlmStoppedError
        model = self.check(model_id)
        if self._running():
            # 切换模型或用新设置重启：等进行中的请求结束（请求都有超时；新请求此时在等锁）
            await self._unless_aborted(self._unused.wait(), abort)
        await self._stop_process()
        self._model_id = model_id
        self._status, self._error = "starting", None
        self._check_vram(model)
        self._on_change()

        if self._config.expose:
            port, key = self._config.port, self._api_key or secrets.token_urlsafe(24)
        else:
            port, key = _free_port(), secrets.token_hex(16)
        cmd = (self._command() if self._command else [str(self._runtime.executable())]) + [
            "-m", str(model.path),
            "--host", "127.0.0.1",
            "--port", str(port),
            "--api-key", key,
            "--alias", model.id,
            # 放到 GPU 的层数由 llama.cpp 按空闲显存决定（见模块说明）；不要写死成全部，否则显存不足时启动超时
            "-ngl", "auto",
            "-c", str(CTX_SIZE),
            "--parallel", str(PARALLEL),
            "--no-webui",
            # 翻译不需要思考过程，统一关闭以降低延迟（等同模板参数 enable_thinking=false）
            "--reasoning", "off",
        ]  # fmt: skip
        if self._config.idle_seconds > 0:
            cmd += ["--sleep-idle-seconds", str(self._config.idle_seconds)]

        env = dict(os.environ)
        # torch 自带的 CUDA 运行库放在 PATH 最前，保证 llama.cpp 用到的 cudart / cublas 版本足够新
        env["PATH"] = os.pathsep.join([*map(str, cuda_library_dirs()), env.get("PATH", "")])
        self._log_file.parent.mkdir(parents=True, exist_ok=True)
        self._log_handle = open(self._log_file, "wb")
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        try:
            self._proc = subprocess.Popen(
                cmd, stdin=subprocess.DEVNULL, stdout=self._log_handle, stderr=subprocess.STDOUT, env=env, creationflags=flags
            )
        except OSError as exc:
            self._close_log()
            self._fail(f"无法启动 llama-server：{exc}")
            raise LlmServerError(self._error or "") from exc
        self._job.assign(self._proc)
        log.info("llama-server 启动中：模型 %s，端口 %s，pid %s", model.id, port, self._proc.pid)

        try:
            await self._unless_aborted(self._wait_healthy(port), abort)
        except LlmStoppedError:
            await self._stop_process()
            self._model_id = None
            self._status, self._error = "stopped", None
            self._on_change()
            raise
        except LlmServerError as exc:
            await self._stop_process()
            self._fail(str(exc))
            raise
        except asyncio.CancelledError:
            # 调用方被取消（实时会话结束、翻译被取消等）：中止加载，不留下无人监视、占着显存的进程。
            # 已处于取消状态，不再 await，结束进程交给线程池在后台完成
            proc, handle = self._detach()
            asyncio.get_running_loop().run_in_executor(None, self._terminate, proc, handle)
            self._model_id = None
            self._status, self._error = "stopped", None
            self._on_change()
            raise
        self._endpoint = Endpoint(f"http://127.0.0.1:{port}/v1", key, model.id, model.profile)
        self._status = "running"
        if self._last_model != model_id:
            self._last_model = model_id
            self._save_config()
        self._watcher = asyncio.create_task(self._watch(self._proc))
        log.info("llama-server 已就绪：%s", model.id)
        self._on_change()

    def _check_vram(self, model: ServedModel) -> None:
        """启动前检查空闲显存：不够把模型全部放进显存时记录 low_vram（llama.cpp 会把部分层留在 CPU 上，翻译变慢）。"""
        self._low_vram = None
        self._free_at_start = self._free_vram_mb()
        try:
            size_mb = model.path.stat().st_size // 2**20
        except OSError:
            return  # 文件问题由 llama-server 自己报告
        if self._free_at_start is None:
            return  # 没有 CUDA：本来就在 CPU 上运行
        need = size_mb + RUNTIME_OVERHEAD_MB + FIT_MARGIN_MB
        if self._free_at_start < need:
            self._low_vram = LowVram(need_mb=need, free_mb=self._free_at_start)
            log.warning("空闲显存不足：%s 约需 %d MB，当前 %d MB，部分层将在 CPU 上运行", model.id, need, self._free_at_start)

    def _timeout_message(self) -> str:
        """启动超时的说明：最常见的原因是显存被其他程序占用。"""
        free = f"，启动时空闲显存 {self._free_at_start / 1024:.1f} GB" if self._free_at_start is not None else ""
        return (
            f"llama-server 在 {self._startup_timeout:.0f} 秒内未就绪（可能是显存不足{free}："
            f"请关闭占用显存的程序后重试，或改用更小的翻译模型）{self._log_tail()}"
        )

    async def _wait_healthy(self, port: int) -> None:
        """等待 /health 返回 200（加载中为 503）；进程提前退出或超时则报错。"""
        deadline = time.monotonic() + self._startup_timeout
        # trust_env=False：访问回环地址不走用户设置的 HTTP 代理
        async with httpx.AsyncClient(timeout=2.0, trust_env=False) as client:
            while True:
                proc = self._proc
                if proc is None or proc.poll() is not None:
                    code = proc.returncode if proc is not None else "?"
                    raise LlmServerError(f"llama-server 启动失败（退出码 {code}）{self._log_tail()}")
                try:
                    resp = await client.get(f"http://127.0.0.1:{port}/health")
                    if resp.status_code == 200:
                        return
                except httpx.HTTPError:
                    pass
                if time.monotonic() > deadline:
                    raise LlmServerError(self._timeout_message())
                await asyncio.sleep(HEALTH_POLL)

    async def _watch(self, proc: subprocess.Popen) -> None:
        """运行中进程意外退出时更新状态；下次 ensure 会自动重启。"""
        while proc.poll() is None:
            await asyncio.sleep(WATCH_INTERVAL)
        if proc is self._proc:
            log.warning("llama-server 意外退出（退出码 %s）", proc.returncode)
            self._close_log()
            self._proc, self._endpoint = None, None
            self._fail(f"llama-server 意外退出（退出码 {proc.returncode}）{self._log_tail()}")

    def _fail(self, message: str) -> None:
        self._status, self._error = "error", message
        self._on_change()

    def _log_tail(self) -> str:
        try:
            lines = self._log_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()
        except OSError:
            return ""
        # 模型里 llama.cpp 用不到的张量（如多 token 预测层）每个都会打印一行警告，不是失败原因，略去
        tail = [ln for ln in lines if ln.strip() and "unused tensor" not in ln][-LOG_TAIL_LINES:]
        return ("：\n" + "\n".join(tail)) if tail else ""

    def _close_log(self) -> None:
        if self._log_handle is not None:
            self._log_handle.close()
            self._log_handle = None

    def _detach(self) -> tuple[subprocess.Popen | None, IO[bytes] | None]:
        """取下当前进程与日志句柄（在事件循环中调用）：停止监视、清空访问地址，由调用方负责结束。"""
        if self._watcher is not None:
            self._watcher.cancel()
            self._watcher = None
        proc, self._proc = self._proc, None
        handle, self._log_handle = self._log_handle, None
        self._endpoint = None
        return proc, handle

    @staticmethod
    def _terminate(proc: subprocess.Popen | None, handle: IO[bytes] | None) -> None:
        """结束进程并关闭日志（阻塞，最长约 15 秒；放在线程池中执行，不卡住事件循环）。"""
        try:
            if proc is not None and proc.poll() is None:
                proc.terminate()  # Windows 上即 TerminateProcess
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("结束 llama-server 失败：%s", exc)
        finally:
            if handle is not None:
                handle.close()

    async def _stop_process(self) -> None:
        """结束当前进程（显存释放、CUDA 清理可能要几秒，在线程池中等待）。"""
        proc, handle = self._detach()
        await asyncio.to_thread(self._terminate, proc, handle)

    async def stop(self) -> None:
        self._abort_starts()
        async with self._lock:
            await self._stop_process()
            self._model_id = None
            self._status, self._error = "stopped", None
        self._on_change()

    async def remove_model(self, model_id: str, delete: Callable[[], None]) -> None:
        """删除翻译模型：持锁停止正在运行的该模型，再在线程池中执行 delete。

        持锁保证删除期间不会有翻译请求把该模型重新启动（它们等到锁释放后会因模型已不存在而失败）。
        正在加载该模型时先打断加载；正在使用时与切换模型一样，等已发出的请求结束。
        """
        if self._status == "starting" and self._model_id == model_id:
            self._abort_starts()
        async with self._lock:
            if self._model_id == model_id:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._unused.wait(), REMOVE_WAIT)
                await self._stop_process()
                self._model_id = None
                self._status, self._error = "stopped", None
                self._on_change()
            await asyncio.to_thread(delete)
            if self._last_model == model_id:
                self._last_model = None
                self._save_config()

    async def autostart(self) -> None:
        """后端启动时：开放模式下自动加载上次使用的模型（失败只记录，不影响后端启动）。"""
        if not self._config.expose or not self._last_model:
            return
        try:
            await self.ensure(self._last_model)
        except LlmServerError as exc:
            log.warning("自动启动内置推理服务失败：%s", exc)

    async def shutdown(self) -> None:
        # 不等锁：正在加载模型时等锁可能要很久（最长 STARTUP_TIMEOUT），直接结束进程；
        # 加载中的 _start_locked 随后会发现进程已不在并自行报错退出
        await self._stop_process()
        self._status = "stopped"
