"""多线程分段下载器（支持断点续传）。

大文件按 HTTP Range 切成若干段，由多个线程并行下载，每段写入独立的 ``<文件>.part<序号>``，
最后按顺序拼接成目标文件。每段只做追加写入：
- 不需要预分配整个文件（Windows/NTFS 在远偏移处写入会先同步填零，导致开头长时间“卡住”）
- 断点续传时每段的进度就是分段文件的大小，可靠且无需频繁记录
分段计划保存在 ``<文件>.part.json``，中断后再次下载会从断点继续。
服务器不支持 Range 时退回单线程整文件下载。

Hugging Face 的 ``/resolve/`` 地址会重定向到带签名的 CDN 地址：先解析一次最终地址供各线程复用，
签名过期（401/403）时重新解析。
"""

from __future__ import annotations

import json
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.parse import quote

import httpx

READ_CHUNK = 1 << 20  # 每次读取 1 MB
MIN_SEGMENT = 16 << 20  # 小于 16 MB 的文件不分段
MAX_RETRIES = 6
COPY_BUFFER = 16 << 20


class DownloadCancelled(Exception):
    pass


class _Expired(Exception):
    """签名地址过期，需要重新解析。"""


def resolve_url(endpoint: str, repo: str, path: str, revision: str = "main") -> str:
    return f"{endpoint}/{repo}/resolve/{revision}/{quote(path)}"


@dataclass
class _Segment:
    index: int
    start: int
    end: int  # 含

    @property
    def length(self) -> int:
        return self.end - self.start + 1


def plan_segments(size: int, threads: int) -> list[_Segment]:
    """把 [0, size) 切成最多 threads 段，每段不小于 MIN_SEGMENT / 2。"""
    count = max(1, min(threads, size // (MIN_SEGMENT // 2) or 1))
    step = -(-size // count)
    return [_Segment(i, start, min(size, start + step) - 1) for i, start in enumerate(range(0, size, step))]


def _part_path(dest: Path, seg: _Segment) -> Path:
    return dest.with_name(f"{dest.name}.part{seg.index}")


def _load_plan(state_file: Path, size: int) -> list[_Segment] | None:
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        if data["size"] != size:
            return None
        return [_Segment(**s) for s in data["segments"]]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def download_file(
    client: httpx.Client,
    url: str,
    dest: Path,
    size: int,
    *,
    threads: int = 8,
    on_bytes: Callable[[int], None] = lambda n: None,
    cancel: threading.Event | None = None,
) -> None:
    """下载单个文件到 dest。已完整存在（大小一致）时直接跳过。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if size >= 0 and dest.exists() and dest.stat().st_size == size:
        on_bytes(size)
        return

    if 0 <= size < MIN_SEGMENT:
        # 小文件不分段：省掉一次探测请求（每次往返经代理 / CDN 可能要 1 秒以上），直接整文件下载
        part = dest.with_name(dest.name + ".part")
        _download_single(client, url, part, on_bytes, cancel)
        if part.stat().st_size != size:
            raise IOError(f"{dest.name} 大小不符：期望 {size}，实际 {part.stat().st_size}")
        part.replace(dest)
        return

    final_url, total, ranged = _probe(client, url)
    if size < 0:
        size = total

    if not ranged or size < MIN_SEGMENT or threads <= 1:
        part = dest.with_name(dest.name + ".part")
        _download_single(client, final_url, part, on_bytes, cancel)
        if size >= 0 and part.stat().st_size != size:
            raise IOError(f"{dest.name} 大小不符：期望 {size}，实际 {part.stat().st_size}")
        part.replace(dest)
        return

    state_file = dest.with_name(dest.name + ".part.json")
    segments = _load_plan(state_file, size)
    if segments is None:
        segments = plan_segments(size, threads)
        for seg in segments:
            _part_path(dest, seg).unlink(missing_ok=True)
        state_file.write_text(json.dumps({"size": size, "segments": [s.__dict__ for s in segments]}), encoding="utf-8")

    # 续传：先报告已完成的部分
    on_bytes(sum(min(seg.length, _size_of(_part_path(dest, seg))) for seg in segments))

    url_box = [final_url]
    url_lock = threading.Lock()

    def refresh_url() -> None:
        with url_lock:
            url_box[0] = _probe(client, url)[0]

    pending = [s for s in segments if _size_of(_part_path(dest, s)) < s.length]
    if pending:
        with ThreadPoolExecutor(max_workers=min(threads, len(pending))) as pool:
            futures = [
                pool.submit(_download_segment, client, url_box, refresh_url, _part_path(dest, seg), seg, on_bytes, cancel)
                for seg in pending
            ]
            for fut in futures:
                fut.result()  # 任一段失败则抛出

    _assemble(dest, segments)
    state_file.unlink(missing_ok=True)


def _size_of(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _assemble(dest: Path, segments: list[_Segment]) -> None:
    """校验各段长度后拼接：第一段直接改名（免复制），其余依次追加。"""
    for seg in segments:
        actual = _size_of(_part_path(dest, seg))
        if actual != seg.length:
            raise IOError(f"{dest.name} 第 {seg.index} 段大小不符：期望 {seg.length}，实际 {actual}")
    tmp = dest.with_name(dest.name + ".assembling")
    _part_path(dest, segments[0]).replace(tmp)
    with open(tmp, "ab") as out:
        for seg in segments[1:]:
            part = _part_path(dest, seg)
            with open(part, "rb") as src:
                shutil.copyfileobj(src, out, COPY_BUFFER)
            part.unlink()
    tmp.replace(dest)


def _probe(client: httpx.Client, url: str) -> tuple[str, int, bool]:
    """跟随重定向拿到最终地址，同时判断是否支持 Range、获取总大小。"""
    with client.stream("GET", url, headers={"Range": "bytes=0-0"}, follow_redirects=True) as resp:
        resp.raise_for_status()
        final = str(resp.url)
        if resp.status_code == 206:
            # Content-Range: bytes 0-0/12345
            total = int(resp.headers.get("content-range", "*/-1").rsplit("/", 1)[-1])
            return final, total, True
        return final, int(resp.headers.get("content-length", -1)), False


def _check(cancel: threading.Event | None) -> None:
    if cancel is not None and cancel.is_set():
        raise DownloadCancelled


def _download_single(client, url, part: Path, on_bytes, cancel) -> None:
    for attempt in range(MAX_RETRIES):
        written = 0
        try:
            with client.stream("GET", url, follow_redirects=True) as resp, open(part, "wb") as f:
                resp.raise_for_status()
                for chunk in resp.iter_bytes(READ_CHUNK):
                    _check(cancel)
                    f.write(chunk)
                    written += len(chunk)
                    on_bytes(len(chunk))
            return
        except (httpx.TransportError, httpx.HTTPStatusError):
            on_bytes(-written)  # 整文件重下：撤回已报告的进度
            if attempt == MAX_RETRIES - 1:
                raise
            time.sleep(min(30, 2**attempt))


def _download_segment(client, url_box, refresh_url, part: Path, seg: _Segment, on_bytes, cancel) -> None:
    attempt = 0
    while True:
        done = _size_of(part)
        if done >= seg.length:
            if done > seg.length:  # 理论上不会发生：截掉多余部分
                with open(part, "r+b") as f:
                    f.truncate(seg.length)
            return
        _check(cancel)
        try:
            headers = {"Range": f"bytes={seg.start + done}-{seg.end}"}
            with client.stream("GET", url_box[0], headers=headers, follow_redirects=True) as resp:
                if resp.status_code in (401, 403, 410):
                    raise _Expired
                resp.raise_for_status()
                if resp.status_code != 206:
                    raise IOError("服务器在下载中途不再支持分段请求")
                with open(part, "ab") as f:
                    remaining = seg.length - done
                    for chunk in resp.iter_bytes(READ_CHUNK):
                        _check(cancel)
                        chunk = chunk[:remaining]
                        f.write(chunk)
                        remaining -= len(chunk)
                        on_bytes(len(chunk))
                        if remaining <= 0:
                            break
            attempt = 0
        except _Expired:
            # 签名地址过期，重新解析后继续。刚解析的地址仍被拒绝说明不是过期（下载源限流、被拦截等），
            # 同样计入重试次数，否则会不停地请求且永远不报错
            attempt += 1
            if attempt >= MAX_RETRIES:
                raise IOError(f"下载源拒绝了请求（多次返回 401 / 403）：{part.name}，请稍后重试或更换下载源") from None
            if attempt > 1:
                time.sleep(min(30, 2**attempt))
            refresh_url()
        except (httpx.TransportError, httpx.HTTPStatusError, IOError):
            attempt += 1
            if attempt >= MAX_RETRIES:
                raise
            time.sleep(min(30, 2**attempt))
