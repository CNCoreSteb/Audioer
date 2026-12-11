"""内置推理服务的组合入口：推理程序（LlamaRuntime）+ 服务进程（LlamaServer），统一推送状态。"""

from __future__ import annotations

from pathlib import Path
from typing import Callable

from ..schemas import LlmEvent, LlmState
from .runtime import LlamaRuntime
from .server import LlamaServer, ServedModel


class LlmService:
    def __init__(
        self,
        data_dir: Path,
        resolve_model: Callable[[str], ServedModel],
        publish: Callable[[dict], None],
        *,
        runtime: LlamaRuntime | None = None,  # 测试注入
        server_command: Callable[[], list[str]] | None = None,  # 测试注入
        startup_timeout: float | None = None,
        free_vram_mb: Callable[[], int | None] | None = None,  # 测试注入：空闲显存（测试不依赖真实显卡）
    ) -> None:
        self._publish = publish
        self.runtime = runtime or LlamaRuntime(data_dir / "runtimes", self.notify)
        kw: dict = {} if startup_timeout is None else {"startup_timeout": startup_timeout}
        if free_vram_mb is not None:
            kw["free_vram_mb"] = free_vram_mb
        self.server = LlamaServer(self.runtime, resolve_model, data_dir, self.notify, command=server_command, **kw)

    def state(self) -> LlmState:
        return LlmState(runtime=self.runtime.info(), server=self.server.info())

    def notify(self) -> None:
        # 构造期间 server 尚未创建时忽略（runtime 不会在构造中回调，这里只是防御）
        if getattr(self, "server", None) is None:
            return
        self._publish(LlmEvent(state=self.state()).dump())

    async def remove_runtime(self) -> None:
        """卸载推理程序：先停止服务（运行中的 exe 无法删除）。"""
        await self.server.stop()
        self.runtime.remove()

    async def shutdown(self) -> None:
        await self.runtime.shutdown()
        await self.server.shutdown()
