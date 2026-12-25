"""模型下载 / 手动导入测试：用本地 HTTP 服务模拟 Hugging Face 与魔搭（文件列表接口、resolve 重定向、CDN Range）。"""

import asyncio
import json
import os
import re
import shutil
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

from audioer_backend.models import sources as sources_mod
from audioer_backend.models.catalog import ALL_ENTRIES, validate_model_dir
from audioer_backend.models.downloader import DownloadCancelled, download_file, plan_segments, resolve_url
from audioer_backend.models.store import COMPLETE_MARKER, ModelDeleteError, ModelStore

BIG = os.urandom(40 * 2**20 + 12345)  # 大于分段阈值，且不是整 MB
FILES = {
    "config.json": b'{"x": 1}',
    "tokenizer.json": b"{}",
    "preprocessor_config.json": b"{}",
    "model.bin": BIG,
}


class FakeHub:
    def __init__(self, *, ranges: bool = True) -> None:
        self.ranges = ranges
        self.requests: list[str] = []  # 记录 CDN 收到的 Range 头
        self.api_calls: list[str] = []  # 记录文件列表接口的请求路径（区分 HF / 魔搭）
        self.lock = threading.Lock()
        hub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):  # noqa: N802
                path = self.path.split("?")[0]
                listing = None
                if path.startswith("/api/models/"):  # HuggingFace / hf-mirror
                    listing = {"siblings": [{"rfilename": k, "size": len(v)} for k, v in FILES.items()]}
                elif re.match(r"^/api/v1/models/[^/]+/[^/]+/repo/files$", path):  # 魔搭：含目录条目（Type=tree）
                    files = [{"Path": k, "Name": k, "Size": len(v), "Type": "blob"} for k, v in FILES.items()]
                    listing = {"Code": 200, "Success": True, "Data": {"Files": [{"Path": "sub", "Type": "tree"}, *files]}}
                if listing is not None:
                    with hub.lock:
                        hub.api_calls.append(path)
                    body = json.dumps(listing).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                m = re.match(r"^/(?:models/)?[^/]+/[^/]+/resolve/(?:main|master)/(.+)$", path)
                if m:  # 与 HF / 魔搭一样重定向到 CDN
                    self.send_response(302)
                    self.send_header("Location", f"/cdn/{m.group(1)}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = FILES[path.removeprefix("/cdn/")]
                rng = self.headers.get("Range")
                with hub.lock:
                    hub.requests.append(rng or "")
                if rng and hub.ranges:
                    a, b = rng.removeprefix("bytes=").split("-")
                    a, b = int(a), min(int(b) if b else len(data) - 1, len(data) - 1)
                    chunk = data[a : b + 1]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {a}-{b}/{len(data)}")
                else:
                    chunk = data
                    self.send_response(200)
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture
def hub():
    h = FakeHub()
    yield h
    h.close()


def test_plan_segments_covers_whole_file_without_overlap():
    segs = plan_segments(100 * 2**20 + 7, 8)
    assert len(segs) == 8
    assert segs[0].start == 0 and segs[-1].end == 100 * 2**20 + 6
    assert all(b.start == a.end + 1 for a, b in zip(segs, segs[1:]))


def test_multithreaded_download_matches_source(tmp_path, hub):
    got = []
    dest = tmp_path / "model.bin"
    with httpx.Client() as c:
        download_file(c, resolve_url(hub.url, "org/repo", "model.bin"), dest, len(BIG), threads=8, on_bytes=got.append)
    assert dest.read_bytes() == BIG
    assert sum(got) == len(BIG)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["model.bin"]  # 分段文件与计划文件均已清理
    # 1 次探测 + 多个并行分段
    assert len([r for r in hub.requests if r != "bytes=0-0"]) >= 4


def test_resume_only_fetches_missing_bytes(tmp_path, hub):
    dest = tmp_path / "model.bin"
    url = resolve_url(hub.url, "org/repo", "model.bin")
    cancel = threading.Event()
    seen = [0]

    def stop_midway(n):
        seen[0] += n
        if seen[0] > len(BIG) // 3:
            cancel.set()

    with httpx.Client() as c:
        with pytest.raises(DownloadCancelled):
            download_file(c, url, dest, len(BIG), threads=4, on_bytes=stop_midway, cancel=cancel)
        assert (tmp_path / "model.bin.part.json").exists()
        hub.requests.clear()
        resumed = []
        download_file(c, url, dest, len(BIG), threads=4, on_bytes=resumed.append)
    assert dest.read_bytes() == BIG
    assert resumed[0] > 0  # 先报告了已完成的部分
    assert sum(resumed) == len(BIG)
    # 续传时每段都从非零偏移开始
    starts = [int(r.split("=")[1].split("-")[0]) for r in hub.requests if r and r != "bytes=0-0"]
    assert starts and all(s > 0 for s in starts)


def test_falls_back_to_single_stream_without_range_support(tmp_path):
    h = FakeHub(ranges=False)
    try:
        dest = tmp_path / "model.bin"
        with httpx.Client() as c:
            download_file(c, resolve_url(h.url, "org/repo", "model.bin"), dest, len(BIG), threads=8)
        assert dest.read_bytes() == BIG
        assert h.requests.count("") == 1  # 一次整文件请求
    finally:
        h.close()


def test_skips_complete_files(tmp_path, hub):
    dest = tmp_path / "config.json"
    dest.write_bytes(FILES["config.json"])
    with httpx.Client() as c:
        download_file(c, resolve_url(hub.url, "org/repo", "config.json"), dest, len(FILES["config.json"]))
    assert hub.requests == []


def test_small_download_checks_size_before_replacing(tmp_path):
    """小文件不经过分段拼接，同样不能把偏短的响应当作完整文件。"""
    dest = tmp_path / "config.json"

    def handler(request):
        return httpx.Response(200, content=b"short")

    with httpx.Client(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(IOError, match="大小不符"):
            download_file(c, "http://cdn/config.json", dest, 100)
    assert not dest.exists()


@pytest.fixture
def store(tmp_path, monkeypatch, hub):
    # "test" 模拟 HF 接口，"test-ms" 模拟魔搭；魔搭缺少的模型退回 "test"（代替真实的 hf-mirror）
    monkeypatch.setitem(sources_mod.HF_ENDPOINTS, "test", hub.url)
    monkeypatch.setitem(sources_mod.MODELSCOPE_ENDPOINTS, "test-ms", hub.url)
    monkeypatch.setattr(sources_mod, "MODELSCOPE_FALLBACK", "test")
    events = []
    s = ModelStore(tmp_path / "models", publish=events.append, engine_unavailable_reason=lambda e: None)
    return s, events


async def test_store_download_end_to_end_in_subprocess(store):
    s, events = store
    await s.download("whisper-large-v3-turbo", source="test", threads=8)
    await asyncio.wait_for(s._downloads["whisper-large-v3-turbo"].task, 120)
    info = s.info("whisper-large-v3-turbo")
    assert info.status == "installed", info.download_error
    assert (s.dir_for("whisper-large-v3-turbo") / "model.bin").read_bytes() == BIG
    progresses = [e.download_progress for e in events if e.status == "downloading" and e.download_progress]
    assert progresses == sorted(progresses)


async def test_store_reports_unknown_source(store):
    s, _ = store
    with pytest.raises(ValueError):
        await s.download("whisper-large-v3-turbo", source="nope")


async def test_store_downloads_from_modelscope(store, hub):
    """魔搭有该模型：用魔搭的文件列表接口与 resolve 地址（Range 分段下载照常）。"""
    s, _ = store
    await s.download("whisper-large-v3", source="test-ms", threads=8)
    await asyncio.wait_for(s._downloads["whisper-large-v3"].task, 120)
    info = s.info("whisper-large-v3")
    assert info.status == "installed", info.download_error
    assert (s.dir_for("whisper-large-v3") / "model.bin").read_bytes() == BIG
    assert hub.api_calls == ["/api/v1/models/Systran/faster-whisper-large-v3/repo/files"]
    assert any(r.startswith("bytes=") for r in hub.requests)


async def test_modelscope_falls_back_for_models_it_lacks(store, hub):
    """魔搭没有的模型（Whisper turbo）改用 HF 镜像，不报错。"""
    s, _ = store
    await s.download("whisper-large-v3-turbo", source="test-ms", threads=4)
    await asyncio.wait_for(s._downloads["whisper-large-v3-turbo"].task, 120)
    assert s.info("whisper-large-v3-turbo").status == "installed"
    assert hub.api_calls == ["/api/models/dropbox-dash/faster-whisper-large-v3-turbo"]


def test_modelscope_mapping_matches_catalog():
    """有魔搭仓库的条目与 resolve_source 的选择一致；辅助模型（对齐器）也在魔搭上。"""
    turbo, qwen, aligner = (ALL_ENTRIES[i] for i in ("whisper-large-v3-turbo", "qwen3-asr-1.7b", "qwen3-forced-aligner-0.6b"))
    assert sources_mod.resolve_source(turbo, "modelscope") == ("hf-mirror", turbo.repo)
    assert sources_mod.resolve_source(qwen, "modelscope") == ("modelscope", "Qwen/Qwen3-ASR-1.7B")
    assert sources_mod.resolve_source(aligner, "modelscope")[0] == "modelscope"
    assert sources_mod.resolve_source(qwen, "huggingface") == ("huggingface", qwen.repo)
    assert sources_mod.file_url("modelscope", "Qwen/Qwen3-ASR-1.7B", "a b.json") == (
        "https://www.modelscope.cn/models/Qwen/Qwen3-ASR-1.7B/resolve/master/a%20b.json"
    )


def write_model(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    for name, data in FILES.items():
        (path / name).write_bytes(data[:64])


def write_qwen_model(path: Path, weight: str = "model.safetensors") -> None:
    path.mkdir(parents=True, exist_ok=True)
    for name in ("config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt"):
        (path / name).write_text("{}")
    (path / weight).write_bytes(b"x")


def test_manual_verify_lists_missing_then_installs(store):
    s, _ = store
    entries = s.manual_info("whisper-large-v3-turbo")
    assert len(entries) == 1 and Path(entries[0]["dir"]).is_dir()
    assert "model.bin" in entries[0]["requiredFiles"]
    with pytest.raises(ValueError, match="model.bin"):
        s.verify("whisper-large-v3-turbo")
    write_model(Path(entries[0]["dir"]))
    assert s.verify("whisper-large-v3-turbo").status == "installed"


def test_qwen_manual_info_includes_aligner(store):
    s, _ = store
    entries = s.manual_info("qwen3-asr-1.7b")
    assert [e["id"] for e in entries] == ["qwen3-forced-aligner-0.6b", "qwen3-asr-1.7b"]
    # 魔搭有的模型给出魔搭页面，没有的为 None
    assert entries[1]["modelscopeUrl"] == "https://www.modelscope.cn/models/Qwen/Qwen3-ASR-1.7B/files"
    assert s.manual_info("whisper-large-v3-turbo")[0]["modelscopeUrl"] is None


def test_import_links_external_dir_and_delete_keeps_user_files(store, tmp_path):
    s, _ = store
    external = tmp_path / "my-models" / "turbo"
    write_model(external)
    with pytest.raises(ValueError):
        s.import_dir("whisper-large-v3-turbo", "whisper-large-v3-turbo", str(tmp_path / "empty"))
    info = s.import_dir("whisper-large-v3-turbo", "whisper-large-v3-turbo", str(external))
    assert info.status == "installed"
    assert s.dir_for("whisper-large-v3-turbo") == external.resolve()
    s.delete("whisper-large-v3-turbo")
    assert s.info("whisper-large-v3-turbo").status == "available"
    assert (external / "model.bin").exists()  # 用户自己的文件不能被删


def test_imported_external_folder_missing_is_unavailable_and_recovers(store, tmp_path):
    """手动导入只登记链接：文件夹被移走后立即不可用，放回原处后自动恢复。"""
    s, _ = store
    main = tmp_path / "qwen-main"
    aux = tmp_path / "qwen-aligner"
    write_qwen_model(main)
    write_qwen_model(aux)
    s.import_dir("qwen3-asr-1.7b", "qwen3-asr-1.7b", str(main))
    s.import_dir("qwen3-asr-1.7b", "qwen3-forced-aligner-0.6b", str(aux))
    assert s.is_installed("qwen3-asr-1.7b")

    moved = tmp_path / "main-moved"
    main.rename(moved)
    assert not s.is_installed("qwen3-asr-1.7b")
    reason = s.info("qwen3-asr-1.7b").unavailable_reason
    assert "文件夹不存在" in reason and str(main) in reason
    moved.rename(main)
    assert s.is_installed("qwen3-asr-1.7b")

    moved_aux = tmp_path / "aligner-moved"
    aux.rename(moved_aux)
    assert not s.is_installed("qwen3-asr-1.7b")
    reason = s.info("qwen3-asr-1.7b").unavailable_reason
    assert "文件夹不存在" in reason and str(aux) in reason
    moved_aux.rename(aux)
    assert s.is_installed("qwen3-asr-1.7b")


def test_verify_cleans_download_leftovers_in_managed_dir(store):
    s, _ = store
    home = Path(s.manual_info("whisper-large-v3-turbo")[0]["dir"])
    write_model(home)
    leftovers = [
        "model.bin.part",
        "model.bin.part.json",
        "model.bin.part0",
        "model.bin.part12",
        "model.bin.assembling",
        "sub/weights.safetensors.part3",
    ]
    for name in leftovers:
        path = home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"partial")
    keep = home / "notes.part.txt"
    keep.write_text("不是下载分段", encoding="utf-8")

    assert s.verify("whisper-large-v3-turbo").status == "installed"
    assert all(not (home / name).exists() for name in leftovers)
    assert keep.is_file()


def test_import_cleans_managed_leftovers_but_never_external_files(store, tmp_path):
    s, _ = store
    home = s.home_for("whisper-large-v3-turbo")
    home.mkdir(parents=True)
    managed = home / "model.bin.part0"
    managed.write_bytes(b"partial")
    external = tmp_path / "external"
    write_model(external)
    external_leftover = external / "model.bin.part0"
    external_leftover.write_bytes("用户文件".encode("utf-8"))

    assert s.import_dir("whisper-large-v3-turbo", "whisper-large-v3-turbo", str(external)).status == "installed"
    assert not managed.exists()
    assert external_leftover.read_bytes() == "用户文件".encode("utf-8")  # 外部文件夹一律不动


def test_delete_retries_while_file_is_briefly_in_use(store, monkeypatch):
    s, _ = store
    home = s.home_for("whisper-large-v3-turbo")
    write_model(home)
    (home / COMPLETE_MARKER).write_text("ok")
    held = open(home / "model.bin", "rb")  # 杀毒 / 索引程序扫描时就是这样占用文件的
    waits: list[float] = []

    def sleep(seconds):
        waits.append(seconds)
        if len(waits) == 2:
            held.close()

    monkeypatch.setattr("audioer_backend.files.time.sleep", sleep)
    s.delete("whisper-large-v3-turbo")
    assert len(waits) == 2 and not home.exists()


def test_delete_leaves_model_intact_while_file_stays_in_use(store, monkeypatch):
    """文件一直被占用：报告失败，模型一个文件都不少、仍可使用，之后可以再次删除。"""
    s, _ = store
    home = s.home_for("whisper-large-v3-turbo")
    write_model(home)
    (home / COMPLETE_MARKER).write_text("ok")
    before = sorted(p.name for p in home.iterdir())
    monkeypatch.setattr("audioer_backend.files.time.sleep", lambda _seconds: None)
    with open(home / "model.bin", "rb"):
        with pytest.raises(ModelDeleteError, match="占用.*稍后重试"):
            s.delete("whisper-large-v3-turbo")
    assert sorted(p.name for p in home.iterdir()) == before and s.is_installed("whisper-large-v3-turbo")

    s.delete("whisper-large-v3-turbo")
    assert not home.exists() and not list(s.models_dir.glob(".removed-*"))


def test_leftovers_of_removed_dirs_are_purged_on_start(tmp_path):
    """改名后没能删掉的残留（如仍在运行的 exe）下次启动时清理，不长期占用磁盘。"""
    leftover = tmp_path / "models" / ".removed-abc"
    write_model(leftover)
    ModelStore(tmp_path / "models", publish=lambda _info: None, engine_unavailable_reason=lambda _engine: None)
    assert not leftover.exists()


def test_validate_sharded_safetensors(tmp_path):
    entry = ALL_ENTRIES["qwen3-asr-1.7b"]
    d = tmp_path / "q"
    write_qwen_model(d, weight="model-00001-of-00002.safetensors")
    assert validate_model_dir(entry, d) == ["model.safetensors.index.json"]
    (d / "model.safetensors.index.json").write_text(
        json.dumps({"weight_map": {"a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors"}})
    )
    assert validate_model_dir(entry, d) == ["model-00002-of-00002.safetensors"]
    (d / "model-00002-of-00002.safetensors").write_bytes(b"x")
    assert validate_model_dir(entry, d) == []


@pytest.mark.parametrize(
    "content",
    [
        "不是 json",
        json.dumps({}),
        json.dumps({"weight_map": []}),
        json.dumps({"weight_map": {"a": 1}}),
    ],
)
def test_validate_sharded_safetensors_reports_broken_index(tmp_path, content):
    entry = ALL_ENTRIES["qwen3-asr-1.7b"]
    d = tmp_path / "q"
    write_qwen_model(d, weight="model-00001-of-00002.safetensors")
    (d / "model.safetensors.index.json").write_text(content)
    assert validate_model_dir(entry, d) == ["model.safetensors.index.json（已损坏，请重新下载）"]


def test_validate_single_file_safetensors_does_not_require_index(tmp_path):
    entry = ALL_ENTRIES["qwen3-asr-1.7b"]
    d = tmp_path / "q"
    write_qwen_model(d)
    assert validate_model_dir(entry, d) == []
    # openai/whisper-large-v3 等仓库除 model.safetensors 外还附带一套 fp32 分片，索引是另一个名字
    (d / "model.fp32-00001-of-00002.safetensors").write_bytes(b"x")
    (d / "model.safetensors.index.fp32.json").write_text("{}")
    assert validate_model_dir(entry, d) == []


def test_marker_name_is_stable():
    # 已有安装依赖这个文件名，修改会导致已下载模型被识别为未安装
    assert COMPLETE_MARKER == ".audioer-complete"


def test_download_gives_up_when_source_keeps_refusing(tmp_path, monkeypatch):
    """一直返回 403（限流、被拦截）不是签名过期：重试有限次后报错，不能无限请求。"""
    from audioer_backend.models import downloader

    monkeypatch.setattr(downloader.time, "sleep", lambda s: None)
    count = [0]

    def handler(request):
        if request.headers.get("Range") == "bytes=0-0":
            return httpx.Response(206, headers={"Content-Range": f"bytes 0-0/{len(BIG)}"}, content=b"x")
        count[0] += 1
        return httpx.Response(403)

    with httpx.Client(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(IOError, match="拒绝"):
            download_file(c, "http://cdn/model.bin", tmp_path / "model.bin", len(BIG), threads=2)
    assert count[0] <= 2 * downloader.MAX_RETRIES


@pytest.mark.parametrize("name", ["../evil.py", "a/../../evil.py", "/etc/passwd", "C:/evil", "C:evil", "..\\evil", "\\\\host\\x", "a.txt:stream", ""])
async def test_unsafe_file_names_from_source_are_rejected(store, monkeypatch, name):
    s, _ = store
    monkeypatch.setitem(FILES, name, b"x")
    await s.download("whisper-large-v3-turbo", source="test", threads=2)
    await asyncio.wait_for(s._downloads["whisper-large-v3-turbo"].task, 30)
    info = s.info("whisper-large-v3-turbo")
    assert info.status != "installed" and "不安全" in info.download_error


async def test_shared_aligner_is_downloaded_once(store, monkeypatch):
    """两个 Qwen3-ASR 模型共用对齐器：同时下载时只由一个写入，另一个等它完成后跳过。"""
    s, _ = store
    active: dict[str, int] = {}
    order: list[str] = []

    async def fake(dl, entry, *_a):
        active[entry.id] = active.get(entry.id, 0) + 1
        assert active[entry.id] == 1
        await asyncio.sleep(0.1)
        d = s.home_for(entry.id)
        d.mkdir(parents=True, exist_ok=True)
        (d / COMPLETE_MARKER).write_text("ok")
        order.append(entry.id)
        active[entry.id] -= 1

    monkeypatch.setattr(s, "_download_entry", fake)
    models = ["qwen3-asr-1.7b", "qwen3-asr-0.6b"]
    for m in models:
        await s.download(m, source="test", threads=2)
    # 下载 1.7B 期间删除操作也不能动对齐器（0.6B 正在下载）
    await asyncio.gather(*(d.task for d in list(s._downloads.values())))
    assert sorted(order) == sorted(["qwen3-forced-aligner-0.6b", *models])
    assert all(s._entry_installed(m) for m in models)


async def test_waiting_for_shared_aligner_can_be_cancelled(store, monkeypatch):
    s, _ = store
    release = asyncio.Event()

    async def fake(dl, entry, *_a):
        await release.wait()

    monkeypatch.setattr(s, "_download_entry", fake)
    await s.download("qwen3-asr-1.7b", source="test", threads=2)
    await asyncio.sleep(0.2)
    await s.download("qwen3-asr-0.6b", source="test", threads=2)
    await asyncio.sleep(0.2)
    await asyncio.wait_for(s.cancel("qwen3-asr-0.6b"), 3)
    assert "qwen3-asr-0.6b" not in s._downloads
    release.set()
    await asyncio.gather(*(d.task for d in list(s._downloads.values())))


async def test_deleting_model_keeps_aligner_used_by_running_download(store, monkeypatch):
    s, _ = store
    for m in ("qwen3-asr-1.7b", "qwen3-forced-aligner-0.6b"):
        d = s.home_for(m)
        d.mkdir(parents=True)
        (d / COMPLETE_MARKER).write_text("ok")
    release = asyncio.Event()

    async def fake(dl, entry, *_a):
        await release.wait()

    monkeypatch.setattr(s, "_download_entry", fake)
    await s.download("qwen3-asr-0.6b", source="test", threads=2)
    s.delete("qwen3-asr-1.7b")
    assert s._entry_installed("qwen3-forced-aligner-0.6b")
    release.set()
    await asyncio.gather(*(d.task for d in list(s._downloads.values())))


def test_download_process_exits_with_backend(tmp_path):
    """后端崩溃（不经过正常退出）时下载子进程随之结束，不会残留并继续写文件。"""
    import subprocess
    import sys
    import time

    code = (
        "import multiprocessing as mp, os, sys, time\n"
        "from tests.test_models import _child\n"
        "if __name__ == '__main__':\n"
        "    p = mp.get_context('spawn').Process(target=_child, args=(sys.argv[1],), daemon=True)\n"
        "    p.start()\n"
        "    while not os.path.exists(sys.argv[1]): time.sleep(0.05)\n"
        "    os._exit(3)\n"
    )
    script = tmp_path / "parent.py"
    script.write_text(code, encoding="utf-8")
    beat = tmp_path / "beat"
    root = Path(__file__).resolve().parent.parent
    # 子进程也要优先使用当前克隆的 src：uv 环境中的可编辑安装可能指向另一个克隆
    pythonpath = os.pathsep.join((str(root), str(root / "src"), os.environ.get("PYTHONPATH", "")))
    r = subprocess.run([sys.executable, str(script), str(beat)], cwd=root, env={**os.environ, "PYTHONPATH": pythonpath}, timeout=60)
    assert r.returncode == 3
    time.sleep(1)
    size = beat.stat().st_size
    time.sleep(0.5)
    assert beat.stat().st_size == size  # 子进程已不再写入


def _child(path: str) -> None:
    import time

    from audioer_backend.models.store import _exit_with_parent

    threading.Thread(target=_exit_with_parent, daemon=True).start()
    while True:
        with open(path, "a") as f:
            f.write("x")
        time.sleep(0.05)
