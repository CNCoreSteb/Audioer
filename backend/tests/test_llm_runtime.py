"""llama.cpp 推理程序安装：从本地 HTTP 服务下载假安装包，验证校验、解压、状态与预装目录。"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import io
import threading
import zipfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pytest

from audioer_backend.llm.runtime import (
    COMPLETE_MARKER,
    LLAMA_CPP_BUILD,
    LLAMA_CPP_URL,
    SERVER_EXE,
    LlamaRuntime,
    install_to,
    normalize_github_proxy,
)


class _Quiet(SimpleHTTPRequestHandler):
    def log_message(self, format, *args) -> None:  # noqa: A002 - 与基类签名一致
        pass


@contextlib.contextmanager
def serve_zip(tmp_path, members: dict[str, bytes]):
    """在 127.0.0.1 上提供一个由 members 组成的假安装包，产出 (url, sha256, size)。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in members.items():
            zf.writestr(name, content)
    data = buf.getvalue()
    web = tmp_path / "web"
    web.mkdir(exist_ok=True)
    (web / "llama.zip").write_bytes(data)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(_Quiet, directory=str(web)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}/llama.zip", hashlib.sha256(data).hexdigest(), len(data)
    finally:
        httpd.shutdown()


@pytest.fixture(autouse=True)
def _no_proxy(monkeypatch):
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(var, raising=False)


@pytest.fixture
def served_zip(tmp_path):
    """含 llama-server.exe 的正常安装包。"""
    with serve_zip(tmp_path, {SERVER_EXE: b"fake exe", "ggml.dll": b"fake dll"}) as served:
        yield served


def make_runtime(tmp_path, url, sha, size, **kw) -> tuple[LlamaRuntime, list[str]]:
    seen: list[str] = []
    rt = LlamaRuntime(
        tmp_path / "runtimes",
        lambda: seen.append(rt.info().status),
        url=url,
        sha256=sha,
        size=size,
        unavailable_reason=kw.pop("unavailable_reason", lambda: None),
        **kw,
    )
    return rt, seen


async def test_install_downloads_verifies_and_extracts(tmp_path, served_zip):
    url, sha, size = served_zip
    rt, seen = make_runtime(tmp_path, url, sha, size)
    assert rt.info().status == "missing" and rt.executable() is None
    await rt.install()
    assert rt.info().status == "installing"
    await rt._task  # type: ignore[misc]
    assert rt.info().status == "installed"
    exe = rt.executable()
    assert exe is not None and exe.read_bytes() == b"fake exe"
    assert (rt.install_dir / COMPLETE_MARKER).is_file()
    assert not (rt.runtimes_dir / ".download").exists()  # 安装包已清理
    assert seen[0] == "installing" and seen[-1] == "installed"
    rt.remove()
    assert rt.info().status == "missing"


def test_remove_reports_files_in_use_and_can_be_retried(tmp_path, monkeypatch):
    """文件一直被占用：报告失败，推理程序保持完整（不会删了一半却仍显示已安装），之后可以再次卸载。"""
    rt, _ = make_runtime(tmp_path, "http://x", "0" * 64, 1)
    rt.install_dir.mkdir(parents=True)
    (rt.install_dir / SERVER_EXE).write_bytes(b"exe")
    (rt.install_dir / COMPLETE_MARKER).write_text(LLAMA_CPP_BUILD, encoding="utf-8")
    monkeypatch.setattr("audioer_backend.files.time.sleep", lambda _seconds: None)
    with open(rt.install_dir / SERVER_EXE, "rb"):
        with pytest.raises(RuntimeError, match="其他程序占用"):
            rt.remove()
    assert rt.info().status == "installed" and (rt.install_dir / COMPLETE_MARKER).is_file()

    rt.remove()
    assert rt.info().status == "missing" and not rt.install_dir.exists()


async def test_previous_version_is_reported_and_removed_after_upgrade(tmp_path, served_zip):
    url, sha, size = served_zip
    rt, _ = make_runtime(tmp_path, url, sha, size)
    old = rt.runtimes_dir / "llama.cpp-b100"
    old.mkdir(parents=True)
    (old / SERVER_EXE).write_bytes(b"old exe")
    assert rt.info().previous_version is None  # 没有完成标记：不是完整安装过的版本
    (old / COMPLETE_MARKER).write_text("b100", encoding="utf-8")
    info = rt.info()
    assert info.status == "missing" and info.previous_version == "b100"
    await rt.install()
    assert rt.info().previous_version is None  # 安装中不再提示
    await rt._task  # type: ignore[misc]
    assert rt.info().status == "installed" and rt.info().previous_version is None
    assert not old.exists()  # 新版本装好后删除旧版本


async def test_install_rejects_checksum_mismatch(tmp_path, served_zip):
    url, _sha, size = served_zip
    rt, _ = make_runtime(tmp_path, url, "0" * 64, size)
    await rt.install()
    await rt._task  # type: ignore[misc]
    info = rt.info()
    assert info.status == "error" and "校验失败" in (info.error or "")
    assert rt.executable() is None


async def test_unsupported_platform_and_bundled_dir(tmp_path):
    rt, _ = make_runtime(tmp_path, "http://x", "0" * 64, 1, unavailable_reason=lambda: "仅支持 Windows")
    assert rt.info().status == "unsupported"
    with pytest.raises(RuntimeError, match="仅支持"):
        await rt.install()

    bundled = tmp_path / "bundled"
    bundled.mkdir()
    (bundled / SERVER_EXE).write_bytes(b"exe")
    rt2, _ = make_runtime(tmp_path, "http://x", "0" * 64, 1, bundled_dir=bundled)
    assert rt2.info().status == "installed" and rt2.info().bundled
    assert rt2.executable() == bundled / SERVER_EXE


async def test_install_rejects_path_traversal(tmp_path):
    """与解压临时目录同名前缀的兄弟目录（字符串前缀判断会放过）也必须拒绝。"""
    evil = f"../.extract-{LLAMA_CPP_BUILD}-evil/x.dll"
    with serve_zip(tmp_path, {SERVER_EXE: b"exe", evil: b"bad"}) as (url, sha, size):
        rt, _ = make_runtime(tmp_path, url, sha, size)
        await rt.install()
        await rt._task  # type: ignore[misc]
    info = rt.info()
    assert info.status == "error" and "非法路径" in (info.error or "")
    assert not (rt.runtimes_dir / f".extract-{LLAMA_CPP_BUILD}-evil").exists()


def test_install_to_directory_for_preinstall(tmp_path, served_zip):
    """预装目录（exe 旁的 llama.cpp/）：装到指定目录（llama-server.exe 直接在其中），并可作为预装目录被识别。"""
    url, sha, size = served_zip
    target = tmp_path / "pkg" / "llama.cpp"
    seen: list[tuple[int, int]] = []
    install_to(target, lambda done, total: seen.append((done, total)), url=url, sha256=sha, size=size, unavailable_reason=lambda: None)
    assert (target / SERVER_EXE).read_bytes() == b"fake exe"
    assert not (target.parent / ".llama.cpp.work").exists()  # 临时目录已清理
    rt, _ = make_runtime(tmp_path, "http://x", "0" * 64, 1, bundled_dir=target)
    assert rt.info().status == "installed" and rt.info().bundled

    with pytest.raises(RuntimeError, match="校验失败"):
        install_to(tmp_path / "bad", url=url, sha256="0" * 64, size=size, unavailable_reason=lambda: None)
    assert not (tmp_path / "bad").exists()


def test_normalize_github_proxy():
    assert normalize_github_proxy(None) is None and normalize_github_proxy("  ") is None
    assert normalize_github_proxy("https://gh-proxy.com") == "https://gh-proxy.com/"
    assert normalize_github_proxy(" https://x.example/gh/ ") == "https://x.example/gh/"
    for bad in ("gh-proxy.com", "ftp://x", "https://", "https://a b/"):
        with pytest.raises(ValueError):
            normalize_github_proxy(bad)


@contextlib.contextmanager
def serve_proxy(zip_bytes: bytes):
    """假 GitHub 加速代理：收到“前缀 + 原始地址”形式的请求时返回安装包，并记录请求路径。"""
    paths: list[str] = []

    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, format, *args) -> None:  # noqa: A002
            pass

        def do_GET(self):  # noqa: N802
            paths.append(self.path)
            rng = self.headers.get("Range")
            data = zip_bytes
            if rng:  # 下载器按 Range 分段
                a, b = rng.removeprefix("bytes=").split("-")
                a, b = int(a), min(int(b) if b else len(data) - 1, len(data) - 1)
                data = zip_bytes[a : b + 1]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {a}-{b}/{len(zip_bytes)}")
            else:
                self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}/", paths
    finally:
        httpd.shutdown()


async def test_install_through_github_proxy(tmp_path, monkeypatch):
    """经代理下载：请求地址为“代理前缀 + 官方 GitHub 地址”，安装包照常校验。"""
    monkeypatch.delenv("AUDIOER_LLAMA_CPP_URL", raising=False)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(SERVER_EXE, b"exe")
    data = buf.getvalue()
    with serve_proxy(data) as (prefix, paths):
        rt, _ = make_runtime(tmp_path, None, hashlib.sha256(data).hexdigest(), len(data))
        assert rt.download_url(None) == LLAMA_CPP_URL
        await rt.install(prefix)
        await rt._task
        assert rt.info().status == "installed", rt.info().error
        assert paths and all(p == "/" + LLAMA_CPP_URL for p in paths)


def test_explicit_url_wins_over_proxy(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOER_LLAMA_CPP_URL", "http://local/llama.zip")
    rt = LlamaRuntime(tmp_path, lambda: None)
    assert rt.download_url("https://gh-proxy.com/") == "http://local/llama.zip"
