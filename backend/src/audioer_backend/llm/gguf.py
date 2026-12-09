"""GGUF 文件头读取：只解析元数据（键值对），不读张量。

用途：
- 导入本地 GGUF 时校验文件确实是 GGUF；
- 读取 general.name / general.basename / general.architecture 等信息，用于显示名称和匹配翻译档案。

格式（小端）：magic "GGUF" | version u32 | tensor_count u64 | kv_count u64 | kv × kv_count
每个 kv：key（u64 长度 + UTF-8）| value_type u32 | value。数组为 elem_type u32 + count u64 + 元素。
词表等大数组只跳过不保存；字符串只保留前 MAX_STRING 个字节（聊天模板可能有几十 KB）。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO

MAGIC = b"GGUF"
MAX_STRING = 64 * 1024
# 元数据数量与数组长度的合理上限：超过即视为损坏文件，避免读取垃圾数据时长时间卡住
MAX_KV = 100_000
MAX_ARRAY = 50_000_000
# 数组嵌套层数上限（规范允许数组套数组，正常文件只有一层）：防止构造的文件导致递归过深
MAX_DEPTH = 4

# value_type -> struct 格式（标量）
_SCALAR = {
    0: "<B",  # UINT8
    1: "<b",  # INT8
    2: "<H",  # UINT16
    3: "<h",  # INT16
    4: "<I",  # UINT32
    5: "<i",  # INT32
    6: "<f",  # FLOAT32
    7: "<?",  # BOOL
    10: "<Q",  # UINT64
    11: "<q",  # INT64
    12: "<d",  # FLOAT64
}
_STRING = 8
_ARRAY = 9


class GgufError(ValueError):
    pass


@dataclass
class GgufInfo:
    version: int
    tensor_count: int
    # 标量与字符串元数据；数组只记录长度（键名后缀为 ".len"）
    metadata: dict[str, object] = field(default_factory=dict)

    def get_str(self, key: str) -> str | None:
        value = self.metadata.get(key)
        return value if isinstance(value, str) else None

    @property
    def architecture(self) -> str | None:
        return self.get_str("general.architecture")

    @property
    def display_name(self) -> str | None:
        """优先 general.name，其次 basename + size_label（如 Index-Translate + 2B）。"""
        name = self.get_str("general.name")
        if name:
            return name
        base = self.get_str("general.basename")
        size = self.get_str("general.size_label")
        if base:
            return f"{base}-{size}" if size else base
        return None

    @property
    def context_length(self) -> int | None:
        arch = self.architecture
        value = self.metadata.get(f"{arch}.context_length") if arch else None
        return int(value) if isinstance(value, int) else None

    def identity_text(self) -> str:
        """用于匹配翻译档案的文本：名称相关字段拼在一起。"""
        keys = ("general.name", "general.basename", "general.finetune", "general.base_model.0.name")
        return " ".join(v for k in keys if (v := self.get_str(k)))


def _read_exact(f: BinaryIO, n: int) -> bytes:
    data = f.read(n)
    if len(data) != n:
        raise GgufError("文件不完整（元数据读取到末尾）")
    return data


def _read_u32(f: BinaryIO) -> int:
    return struct.unpack("<I", _read_exact(f, 4))[0]


def _read_u64(f: BinaryIO) -> int:
    return struct.unpack("<Q", _read_exact(f, 8))[0]


def _read_string(f: BinaryIO, keep: bool) -> str | None:
    length = _read_u64(f)
    if length > (1 << 32):
        raise GgufError("元数据字符串长度异常")
    if not keep or length > MAX_STRING:
        # 跳过：超长字符串只保留开头
        head = _read_exact(f, min(length, MAX_STRING)) if keep else b""
        f.seek(length - len(head), 1)
        return head.decode("utf-8", errors="replace") if keep else None
    return _read_exact(f, length).decode("utf-8", errors="replace")


def _skip_value(f: BinaryIO, vtype: int, depth: int = 1) -> None:
    if depth > MAX_DEPTH:
        raise GgufError("元数据数组嵌套过深")
    if vtype in _SCALAR:
        f.seek(struct.calcsize(_SCALAR[vtype]), 1)
    elif vtype == _STRING:
        _read_string(f, keep=False)
    elif vtype == _ARRAY:
        elem = _read_u32(f)
        count = _read_u64(f)
        if count > MAX_ARRAY:
            raise GgufError("元数据数组长度异常")
        if elem in _SCALAR:
            f.seek(struct.calcsize(_SCALAR[elem]) * count, 1)
        else:
            for _ in range(count):
                _skip_value(f, elem, depth + 1)
    else:
        raise GgufError(f"未知的元数据类型：{vtype}")


def read_gguf(path: str | Path) -> GgufInfo:
    """读取 GGUF 元数据；不是 GGUF 或文件损坏时抛出 GgufError。"""
    try:
        f = open(path, "rb", buffering=1 << 16)
    except OSError as exc:
        raise GgufError(f"无法打开文件：{exc}") from exc
    with f:
        if f.read(4) != MAGIC:
            raise GgufError("不是 GGUF 文件")
        version = _read_u32(f)
        if version < 2:
            raise GgufError(f"不支持的 GGUF 版本：{version}")
        tensor_count = _read_u64(f)
        kv_count = _read_u64(f)
        if kv_count > MAX_KV:
            raise GgufError("元数据数量异常")
        info = GgufInfo(version=version, tensor_count=tensor_count)
        for _ in range(kv_count):
            key = _read_string(f, keep=True) or ""
            vtype = _read_u32(f)
            if vtype in _SCALAR:
                fmt = _SCALAR[vtype]
                info.metadata[key] = struct.unpack(fmt, _read_exact(f, struct.calcsize(fmt)))[0]
            elif vtype == _STRING:
                info.metadata[key] = _read_string(f, keep=True)
            elif vtype == _ARRAY:
                elem = _read_u32(f)
                count = _read_u64(f)
                if count > MAX_ARRAY:
                    raise GgufError("元数据数组长度异常")
                info.metadata[f"{key}.len"] = count
                # 小的字符串数组（如 general.tags）保留；词表等大数组直接跳过
                if elem == _STRING and count <= 64:
                    info.metadata[key] = [_read_string(f, keep=True) for _ in range(count)]
                elif elem in _SCALAR:
                    f.seek(struct.calcsize(_SCALAR[elem]) * count, 1)
                else:
                    for _ in range(count):
                        _skip_value(f, elem, 2)
            else:
                raise GgufError(f"未知的元数据类型：{vtype}")
        return info
