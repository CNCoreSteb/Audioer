"""读取 CTranslate2 模型文件（faster-whisper 的 model.bin）的结构信息：只读变量名与形状，跳过权重，几毫秒完成。

用途：导入用户自己的模型时确认它是 Whisper、判断是否多语言；加载前检查 config.json 是否与权重相符
（CTranslate2 自己不检查，配置错误会越界访问内存，使整个后端进程崩溃，Python 捕获不到）。
"""

from __future__ import annotations

import re
import struct
from dataclasses import dataclass
from pathlib import Path

# 词表不小于该值的 Whisper 是多语言模型（英语专用的 *.en 模型为 51864）
MULTILINGUAL_VOCAB = 51865
_BINARY_VERSION = 6  # CTranslate2 支持 Whisper 以来的格式版本，之后没有变过
_MAX_VARIABLES = 100_000  # 防止把其他文件当作模型读取时循环过久
_LAYER = re.compile(r"(encoder|decoder)/layer_(\d+)/")


class Ct2Error(ValueError):
    pass


@dataclass(frozen=True)
class WhisperShape:
    encoder_layers: int
    decoder_layers: int
    heads: int  # 解码器每层的注意力头数
    mels: int  # 梅尔频带数：large-v3 系列为 128，其余为 80
    vocab: int

    @property
    def multilingual(self) -> bool:
        return self.vocab >= MULTILINGUAL_VOCAB


def read_whisper_shape(path: Path) -> WhisperShape:
    """读取 model.bin；不是 CTranslate2 格式的 Whisper 模型时抛出 Ct2Error（中文原因）。"""
    try:
        spec, shapes = _read_shapes(path)
    except (OSError, struct.error, UnicodeDecodeError) as exc:
        raise Ct2Error(f"无法读取 {path.name}：文件已损坏，或不是 CTranslate2 格式") from exc
    if spec != "WhisperSpec":
        raise Ct2Error(f"{path.name} 不是 Whisper 模型（{spec}）")
    layers: dict[str, set[int]] = {"encoder": set(), "decoder": set()}
    for name in shapes:
        m = _LAYER.match(name)
        if m:
            layers[m[1]].add(int(m[2]))
    try:
        vocab, width = shapes["decoder/embeddings/weight"]
        mels = shapes["encoder/conv1/weight"][1]
    except (KeyError, ValueError, IndexError) as exc:
        raise Ct2Error(f"{path.name} 缺少 Whisper 模型应有的权重") from exc
    if not layers["decoder"]:
        raise Ct2Error(f"{path.name} 缺少 Whisper 模型应有的权重")
    # 所有 Whisper 模型每个注意力头都是 64 维
    return WhisperShape(len(layers["encoder"]), len(layers["decoder"]), max(1, width // 64), mels, vocab)


def _read_shapes(path: Path) -> tuple[str, dict[str, tuple[int, ...]]]:
    """格式见 ctranslate2/specs/model_spec.py 的 _serialize（小端，字符串为 长度 + 内容 + \\0）。"""
    size = path.stat().st_size
    with path.open("rb") as f:

        def read(fmt: str) -> tuple[int, ...]:
            return struct.unpack(f"<{fmt}", f.read(struct.calcsize(f"<{fmt}")))

        def read_str() -> str:
            return f.read(read("H")[0]).rstrip(b"\0").decode("utf-8")

        version = read("I")[0]
        if version != _BINARY_VERSION:
            raise Ct2Error(f"{path.name} 不是 CTranslate2 格式，或格式版本不受支持（{version}）")
        spec = read_str()
        _revision, count = read("II")
        if count > _MAX_VARIABLES:
            raise Ct2Error(f"无法读取 {path.name}：文件已损坏")
        shapes: dict[str, tuple[int, ...]] = {}
        for _ in range(count):
            name = read_str()
            rank = read("B")[0]
            shapes[name] = read(f"{rank}I") if rank else ()
            _dtype, nbytes = read("BI")
            f.seek(nbytes, 1)
            if f.tell() > size:  # seek 可以越过文件末尾：文件不完整（下载或复制中断）
                raise Ct2Error(f"{path.name} 不完整，请重新下载或复制")
        return spec, shapes
