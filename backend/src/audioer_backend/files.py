"""数据文件的读写。Windows 上文件被其他程序（杀毒、索引、同步盘、备份）短暂占用时读写都会失败，稍等重试即可。"""

from __future__ import annotations

import time
from pathlib import Path


def replace_with_retry(src: Path, dst: Path, attempts: int = 10) -> None:
    """用 src 原子替换 dst；一直失败时删除 src 并抛出 PermissionError。"""
    for i in range(attempts):
        try:
            src.replace(dst)
            return
        except PermissionError:
            if i == attempts - 1:
                src.unlink(missing_ok=True)
                raise
            time.sleep(0.05 * (i + 1))


def read_text_with_retry(path: Path, attempts: int = 10, delay: float = 0.05) -> str:
    """读取 UTF-8 文本；一直被占用时抛出 PermissionError（文件不存在则立即抛出 FileNotFoundError）。"""
    for i in range(attempts):
        try:
            return path.read_text(encoding="utf-8")
        except PermissionError:
            if i == attempts - 1:
                raise
            time.sleep(delay * (i + 1))
    raise AssertionError("不会执行到这里")
