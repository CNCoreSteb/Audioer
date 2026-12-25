"""数据文件的读写。Windows 上文件被其他程序（杀毒、索引、同步盘、备份）短暂占用时读写都会失败，稍等重试即可。"""

from __future__ import annotations

import shutil
import time
import uuid
from pathlib import Path

REMOVED_PREFIX = ".removed-"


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


def remove_dir(path: Path, attempts: int = 8) -> None:
    """删除目录（不存在时忽略）；其中有文件一直被占用时抛出 PermissionError，目录保持原样。

    直接逐个删除时，遇到被占用的文件会留下删了一半的目录。先整体改名：Windows 上只要有文件被打开或映射，
    改名就会失败，稍等重试即可（共约 1.4 秒）；改名成功后再删，个别删不掉的留给 purge_removed。
    """
    removed = path.with_name(REMOVED_PREFIX + uuid.uuid4().hex)
    for i in range(attempts):
        try:
            path.rename(removed)
            break
        except FileNotFoundError:
            return
        except PermissionError:
            if i == attempts - 1:
                raise
            time.sleep(0.05 * (i + 1))
    purge_removed(path.parent)


def purge_removed(parent: Path) -> None:
    """清理 remove_dir 改名后没能删掉的残留（如仍在运行的 exe）；还删不掉就留到下次。"""
    for d in parent.glob(REMOVED_PREFIX + "*"):
        shutil.rmtree(d, ignore_errors=True)
