"""模型下载 / 手动导入测试：用本地 HTTP 服务模拟 Hugging Face（/api 列表、resolve 重定向、CDN Range）。"""

import asyncio
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

from audioer_backend.models import store as store_mod
from audioer_backend.models.catalog import ALL_ENTRIES, validate_model_dir
from audioer_backend.models.downloader import DownloadCancelled, download_file, plan_segments, resolve_url
from audioer_backend.models.store import COMPLETE_MARKER, ModelStore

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
        self.lock = threading.Lock()
        hub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):  # noqa: N802
                path = self.path.split("?")[0]
                if path.startswith("/api/models/"):
                    body = json.dumps({"siblings": [{"rfilename": k, "size": len(v)} for k, v in FILES.items()]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                m = re.match(r"^/[^/]+/[^/]+/resolve/main/(.+)$", path)
                if m:  # 与 HF 一样重定向到 CDN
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


@pytest.fixture
def store(tmp_path, monkeypatch, hub):
    monkeypatch.setitem(store_mod.HF_ENDPOINTS, "test", hub.url)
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
        await s.download("whisper-large-v3-turbo", source="modelscope")


def write_model(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    for name, data in FILES.items():
        (path / name).write_bytes(data[:64])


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
    ids = [e["id"] for e in s.manual_info("qwen3-asr-1.7b")]
    assert ids == ["qwen3-forced-aligner-0.6b", "qwen3-asr-1.7b"]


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


def test_validate_sharded_safetensors(tmp_path):
    entry = ALL_ENTRIES["qwen3-asr-1.7b"]
    d = tmp_path / "q"
    d.mkdir()
    for name in ("config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt"):
        (d / name).write_text("{}")
    (d / "model-00001-of-00002.safetensors").write_bytes(b"x")
    (d / "model.safetensors.index.json").write_text(
        json.dumps({"weight_map": {"a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors"}})
    )
    assert validate_model_dir(entry, d) == ["model-00002-of-00002.safetensors"]
    (d / "model-00002-of-00002.safetensors").write_bytes(b"x")
    assert validate_model_dir(entry, d) == []


def test_marker_name_is_stable():
    # 已有安装依赖这个文件名，修改会导致已下载模型被识别为未安装
    assert COMPLETE_MARKER == ".audioer-complete"
