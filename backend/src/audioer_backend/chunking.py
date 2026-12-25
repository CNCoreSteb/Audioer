"""与模型无关的纯逻辑：语音区间合并成推理块、文本断句、时间戳对齐。"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

# ---------------------------------------------------------------- 推理块


def group_regions(
    regions: list[tuple[float, float]],
    *,
    max_len: float = 28.0,
    max_gap: float = 2.0,
) -> list[tuple[float, float]]:
    """把 VAD 语音区间合并为不超过 max_len 秒的推理块。

    相邻区间间隔不超过 max_gap 且合并后不超长时合并；单个超长区间等分切开。
    Whisper 的输入窗口为 30 秒，Qwen3-ASR 对齐器单次上限 5 分钟，28 秒对两者都安全。
    """
    chunks: list[tuple[float, float]] = []
    for start, end in regions:
        if end <= start:
            continue
        if chunks:
            cs, ce = chunks[-1]
            if start - ce <= max_gap and end - cs <= max_len:
                chunks[-1] = (cs, end)
                continue
        chunks.append((start, end))

    out: list[tuple[float, float]] = []
    for start, end in chunks:
        length = end - start
        if length <= max_len:
            out.append((start, end))
            continue
        parts = int(-(-length // max_len))  # 向上取整
        step = length / parts
        out.extend((start + i * step, start + (i + 1) * step) for i in range(parts))
    return out


# ---------------------------------------------------------------- 断句

_CJK = re.compile(r"[぀-ヿ㐀-䶿一-鿿豈-﫿]")
_SENTENCE_END = "。！？!?…"
_SENTENCE_END_LATIN = ".!?"
_SOFT_BREAK = "，、；：,;:"
_CLOSERS = "”」』）)\"'"

# 常见英文缩写。称谓 / 头衔后面通常接大写人名，不能按“下一个词大写”判断；
# etc.、e.g. 等后接小写时是句中缩写，后接大写时更可能是上一句真的结束了
_TITLE_ABBREVIATIONS = frozenset({"mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st"})
_CLAUSE_ABBREVIATIONS = frozenset({"etc", "e.g", "i.e", "vs", "cf"})
_ABBREVIATION = re.compile(r"(?:^|[^A-Za-z])([A-Za-z]+(?:\.[A-Za-z]+)*)\.$")


def _abbreviation_kind(prefix: str) -> str | None:
    """prefix 恰好停在某个英文缩写的句点时返回类别（title / initial / clause）。"""
    match = _ABBREVIATION.search(prefix)
    if match is None:
        return None
    token = match.group(1)
    parts = token.split(".")
    if all(len(part) == 1 and part.isupper() for part in parts):
        return "initial"  # 人名首字母、U.S. 等连续大写首字母
    lower = token.lower()
    if lower in _TITLE_ABBREVIATIONS:
        return "title"
    if lower in _CLAUSE_ABBREVIATIONS:
        return "clause"
    return None


def _next_nonspace(text: str, index: int) -> str:
    pos = index + 1
    while pos < len(text) and text[pos].isspace():
        pos += 1
    return text[pos] if pos < len(text) else ""


def is_cjk(text: str) -> bool:
    return bool(_CJK.search(text))


# 中日文及全角标点：与相邻文字之间不需要空格
_WIDE = re.compile(r"[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]")


# 中西文共用的引号、省略号与破折号：判断两侧是否需要空格时跳过，看它们旁边的文字
_NEUTRAL = "“”‘’…—"


def join_sentences(sentences: list[str]) -> str:
    """把 split_sentences 断开的句子拼回一段文字：断句时去掉了句间空白，两侧都是西文时补回一个空格。"""
    out = ""
    for s in sentences:
        before, after = out.rstrip(_NEUTRAL)[-1:], s.lstrip(_NEUTRAL)[:1]
        if out and s and not _WIDE.match(before) and not _WIDE.match(after):
            out += " "
        out += s
    return out


def _inside_word(ch: str, nxt: str) -> bool:
    """ch 与 nxt 之间不能断开：同一个西文单词或数字内部（两侧都不是空白，也都不是中日文）。"""
    return not (nxt == "" or ch.isspace() or nxt.isspace() or _WIDE.match(ch) or _WIDE.match(nxt))


def split_sentences(text: str, *, max_chars: int = 32) -> list[str]:
    """按句末标点断句；过长的句子再按逗号等软断点切开。

    max_chars 以 CJK 字符计（拉丁文本按 2.5 倍放宽，约等于同样的显示宽度）。
    """
    text = text.strip()
    if not text:
        return []
    limit = max_chars if is_cjk(text) else int(max_chars * 2.5)

    sentences: list[str] = []
    buf = ""
    for i, ch in enumerate(text):
        buf += ch
        nxt = text[i + 1] if i + 1 < len(text) else ""
        # 拉丁句号后需跟空白才算句末（避免 3.14 中间断开）；英文缩写再按类别排除
        prev = buf[-2] if len(buf) >= 2 else ""
        latin_end = ch in _SENTENCE_END_LATIN and (nxt == "" or nxt.isspace())
        if ch == "." and latin_end:
            kind = _abbreviation_kind(text[: i + 1])
            if kind in ("title", "initial"):
                latin_end = False
            elif kind == "clause" and (following := _next_nonspace(text, i)) and not following.isupper():
                latin_end = False
            # 首字母缩写的句末与接人名无法可靠区分，宁可不在这里断；两句变长后仍会按单词边界切开，
            # 不会并成一条超长字幕。etc. 等后面接大写开头时按真正的句末处理；位于整段末尾时结果相同
        hard = (
            ch in _SENTENCE_END
            or latin_end
            # 句末标点后紧跟的右引号 / 右括号归入本句，在它之后断开
            or (ch in _CLOSERS and prev != "" and prev in _SENTENCE_END + _SENTENCE_END_LATIN)
        )
        # 西文单词与数字内部不断开（1,000、12:30、过长的英文句子要等到单词结束）
        soft = ch in _SOFT_BREAK and len(buf) >= limit * 0.6 and not _inside_word(ch, nxt)
        too_long = len(buf) >= limit * 1.5 and not _inside_word(ch, nxt)
        if (hard or soft or too_long) and nxt not in _SENTENCE_END + _CLOSERS:
            if buf.strip():
                sentences.append(buf.strip())
            buf = ""
    if buf.strip():
        sentences.append(buf.strip())
    return sentences


# ---------------------------------------------------------------- 时间戳对齐


@dataclass
class TimedToken:
    """对齐器 / 识别器给出的带时间戳的词或字。"""

    text: str
    start: float
    end: float
    probability: float | None = None


def _norm(s: str) -> str:
    # 去掉空白和标点后小写，用于在原文与对齐 token 之间做字符级匹配
    return "".join(c.lower() for c in s if not (c.isspace() or unicodedata.category(c).startswith("P")))


@dataclass
class TimedSentence:
    text: str
    start: float
    end: float
    # 拼接后与 text 完全一致的分词（前端逐字高亮依赖这一点）
    words: list[TimedToken]


def align_sentences(
    sentences: list[str],
    tokens: list[TimedToken],
    *,
    fallback_start: float,
    fallback_end: float,
) -> list[TimedSentence]:
    """把断好的句子映射到 token 时间戳上。

    逐句消耗 token，直到消耗的规范化字符数覆盖该句；token 不足时按字数比例插值。
    每个词的文本取自原句切片，保证 ``"".join(w.text) == sentence``（含标点与空格）。
    """
    out: list[TimedSentence] = []
    ti = 0
    total_chars = sum(len(_norm(s)) for s in sentences) or 1
    cursor = fallback_start
    for sentence in sentences:
        need = len(_norm(sentence))
        taken: list[TimedToken] = []
        got = 0
        while ti < len(tokens) and got < need:
            tok = tokens[ti]
            ti += 1
            n = len(_norm(tok.text))
            if n == 0:
                continue
            taken.append(tok)
            got += n

        if taken:
            words = _slice_words(sentence, taken)
            start, end = taken[0].start, taken[-1].end
        else:
            # 没有可用时间戳：按字数比例分配
            span = (fallback_end - fallback_start) * max(need, 1) / total_chars
            start, end = cursor, min(fallback_end, cursor + span)
            words = []
        cursor = end
        out.append(TimedSentence(text=sentence, start=start, end=max(end, start + 0.05), words=words))
    return out


def _slice_words(sentence: str, tokens: list[TimedToken]) -> list[TimedToken]:
    """按 token 在原句中的位置切片，得到拼接后等于原句的词列表。"""
    words: list[TimedToken] = []
    pos = 0
    lowered = sentence.lower()
    for i, tok in enumerate(tokens):
        key = tok.text.strip().lower()
        found = lowered.find(key, pos) if key else -1
        end = found + len(key) if found >= 0 else min(len(sentence), pos + len(key))
        if i == len(tokens) - 1:
            end = len(sentence)  # 最后一个词吃掉句末标点
        piece = sentence[pos:end]
        if piece:
            words.append(TimedToken(text=piece, start=tok.start, end=tok.end, probability=tok.probability))
        pos = end
    if pos < len(sentence) and words:
        last = words[-1]
        words[-1] = TimedToken(last.text + sentence[pos:], last.start, last.end, last.probability)
    return words
