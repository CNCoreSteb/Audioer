"""翻译档案：针对特定翻译模型的提示词格式、采样参数与内置服务启动参数。

- generic：通用大模型（Ollama / LM Studio / 云端 OpenAI 兼容接口，或导入的任意 GGUF）。
  单条 system 提示词（同声传译风格）+ user 原文；前文与术语并入 system。
- index-translate：B 站 Index-Translate 系列（https://github.com/bilibili/Index-Translate）。
  按官方客户端 inference/llm/translate.py 的模板：不用 system，只发一条中文 user 指令；
  语言用中文名；有前文或术语时改用带【约束要求】的模板，术语为【硬性要求】，前文作为【注意】。
  官方推荐贪心解码（temperature 0）并关闭思考模式。

选用精选模型时直接用目录中绑定的档案；外部服务与导入的 GGUF 按模型名 / 文件名自动识别（match_profile）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Callable, Literal

ProfileId = Literal["generic", "index-translate"]


@dataclass(frozen=True)
class GlossaryTerm:
    source: str
    target: str


@dataclass(frozen=True)
class PromptInput:
    text: str
    source: str | None  # 原文语言代码；未知时为 None
    target: str
    context: list[str]  # 之前若干句原文
    glossary: list[GlossaryTerm]  # 已筛选为原文中出现的术语
    model: str = ""


@dataclass(frozen=True)
class TranslationProfile:
    id: ProfileId
    build: Callable[[PromptInput], list[dict]]
    temperature: float
    # 单句译文的生成上限（防止模型失控时长时间占用）
    max_tokens: int = 512
    # 追加到请求体的参数（OpenAI 兼容服务一般会忽略不认识的字段）
    request_extra: dict = field(default_factory=dict)
    # 按模型名 / 文件名识别该档案
    pattern: re.Pattern | None = None


# ---------------------------------------------------------------- 术语


def relevant_terms(text: str, glossary: list[GlossaryTerm]) -> list[GlossaryTerm]:
    """只保留原文中出现的术语（拉丁字母不区分大小写），避免无关术语干扰译文、浪费上下文。"""
    lowered = text.lower()
    seen: set[str] = set()
    out: list[GlossaryTerm] = []
    for term in glossary:
        src = term.source.strip()
        if not src or not term.target.strip() or src in seen:
            continue
        if src.lower() in lowered:
            seen.add(src)
            out.append(GlossaryTerm(src, term.target.strip()))
    return out


# ---------------------------------------------------------------- generic

LANG_NAMES = {"zh": "Simplified Chinese", "en": "English", "ja": "Japanese"}


def build_generic(p: PromptInput) -> list[dict]:
    """同声传译风格的通用提示词。"""
    src = LANG_NAMES.get(p.source or "", "the source language")
    tgt = LANG_NAMES.get(p.target, p.target)
    system = (
        f"You are a professional simultaneous interpreter. Translate the user's {src} speech transcript into "
        f"{tgt}. The transcript comes from speech recognition and may contain small errors; translate the "
        "intended meaning naturally and concisely. Output only the translation, without quotes, notes or "
        "explanations."
    )
    if p.glossary:
        pairs = "; ".join(f"{t.source} → {t.target}" for t in p.glossary)
        system += f"\n\nAlways translate these terms exactly as given: {pairs}"
    # 前文必须并入同一条 system 消息：Qwen3.5 系等模型的聊天模板只允许 system 出现在开头，
    # 出现第二条 system 时 llama.cpp / LM Studio 会直接报错（实时翻译从第二句起都会带前文）
    if p.context:
        joined = "\n".join(p.context)
        system += f"\n\nPrevious sentences for context (do not translate them):\n{joined}"
    # /no_think 是 Qwen3 系列关闭思考模式的软开关，可降低延迟；
    # 其它模型（如 Gemma）会把它当作待翻译文本的一部分，所以只对 Qwen3 添加
    suffix = " /no_think" if "qwen3" in p.model.lower() else ""
    return [{"role": "system", "content": system}, {"role": "user", "content": p.text + suffix}]


# ---------------------------------------------------------------- index-translate

# 与官方客户端 translate.py 的 LANG_NAMES 一致
INDEX_LANG_NAMES = {"zh": "中文", "en": "英语", "ja": "日语"}


def build_index_translate(p: PromptInput) -> list[dict]:
    """Index-Translate 官方模板。无约束时用简单模板，有前文 / 术语时用 instTrans 约束模板。"""
    src = INDEX_LANG_NAMES.get(p.source or "", "")
    tgt = INDEX_LANG_NAMES.get(p.target, p.target)
    text = p.text.strip()
    if not p.context and not p.glossary:
        content = f"请将以下{src}文本翻译为{tgt}，直接输出翻译结果，不要进行任何解释。\n\n{text}"
        return [{"role": "user", "content": content}]

    # 约束顺序与官方一致：硬性要求（术语）在前，注意事项（前文）在后，统一编号
    reqs: list[str] = []
    if p.glossary:
        reqs.append("【硬性要求】专名/术语对照: " + "、".join(f"{t.source}→{t.target}" for t in p.glossary))
    if p.context:
        reqs.append("【注意】上文仅供理解语境与指代，不要翻译上文：" + " ".join(c.strip() for c in p.context))
    numbered = "\n".join(f"{i + 1}. {r}" for i, r in enumerate(reqs))
    content = (
        f"请将以下{src}文本翻译成{tgt}，并且严格遵循所有约束要求。\n\n"
        f"【源文】\n{text}\n\n【约束要求】\n{numbered}\n\n只输出译文，不要有任何额外说明。"
    )
    return [{"role": "user", "content": content}]


# ---------------------------------------------------------------- 注册表

PROFILES: dict[str, TranslationProfile] = {
    "generic": TranslationProfile(id="generic", build=build_generic, temperature=0.2),
    "index-translate": TranslationProfile(
        id="index-translate",
        build=build_index_translate,
        temperature=0.0,
        request_extra={"chat_template_kwargs": {"enable_thinking": False}},
        pattern=re.compile(r"index[-_ ]?translate", re.IGNORECASE),
    ),
}


def match_profile(*names: str) -> ProfileId:
    """按模型名 / 文件名 / GGUF 元数据识别档案，识别不出时为 generic。"""
    text = " ".join(n for n in names if n)
    for profile in PROFILES.values():
        if profile.pattern is not None and profile.pattern.search(text):
            return profile.id
    return "generic"


def get_profile(profile_id: str | None) -> TranslationProfile:
    return PROFILES.get(profile_id or "generic", PROFILES["generic"])
