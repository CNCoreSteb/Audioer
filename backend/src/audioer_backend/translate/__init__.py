"""实时翻译：OpenAI 兼容接口（本地 Ollama / LM Studio / vLLM，或云端）与 DeepL。"""

from __future__ import annotations

import re
from abc import ABC, abstractmethod

import httpx

from ..schemas import TranslatorConfig

LANG_NAMES = {"zh": "Simplified Chinese", "en": "English", "ja": "Japanese"}
DEEPL_TARGET = {"zh": "ZH-HANS", "en": "EN-US", "ja": "JA"}
DEEPL_SOURCE = {"zh": "ZH", "en": "EN", "ja": "JA"}

_THINK = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
# 模型有时会把整句译文包在引号里：左引号 -> 对应的右引号
_QUOTE_PAIRS = {'"': '"', "'": "'", "“": "”", "「": "」", "『": "』"}


class TranslationError(RuntimeError):
    pass


class Translator(ABC):
    @abstractmethod
    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        """翻译一句话。context 为之前的若干句原文，用于保持术语和指代一致。"""

    async def aclose(self) -> None:
        pass


def build_messages(
    text: str, *, source: str | None, target: str, context: list[str], model: str = ""
) -> list[dict]:
    """构造同声传译风格的提示词（单独抽出便于测试）。"""
    src = LANG_NAMES.get(source or "", "the source language")
    tgt = LANG_NAMES.get(target, target)
    system = (
        f"You are a professional simultaneous interpreter. Translate the user's {src} speech transcript into "
        f"{tgt}. The transcript comes from speech recognition and may contain small errors; translate the "
        "intended meaning naturally and concisely. Output only the translation, without quotes, notes or "
        "explanations."
    )
    # 前文必须并入同一条 system 消息：Qwen3.5 系等模型的聊天模板只允许 system 出现在开头，
    # 出现第二条 system 时 llama.cpp / LM Studio 会直接报错（实时翻译从第二句起都会带前文）
    if context:
        joined = "\n".join(context)
        system += f"\n\nPrevious sentences for context (do not translate them):\n{joined}"
    # /no_think 是 Qwen3 系列关闭思考模式的软开关，可降低延迟；
    # 其它模型（如 Gemma）会把它当作待翻译文本的一部分，所以只对 Qwen3 添加
    suffix = " /no_think" if "qwen3" in model.lower() else ""
    return [{"role": "system", "content": system}, {"role": "user", "content": text + suffix}]


def clean_output(text: str) -> str:
    """去掉思考过程、包裹引号和多余空白。"""
    text = _THINK.sub("", text).strip()
    if len(text) >= 2 and _QUOTE_PAIRS.get(text[0]) == text[-1]:
        text = text[1:-1].strip()
    return text


class OpenAICompatibleTranslator(Translator):
    def __init__(
        self,
        base_url: str,
        model: str,
        api_key: str | None = None,
        timeout: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,  # 测试注入
    ) -> None:
        if not model:
            raise TranslationError("未配置翻译模型名称")
        self.model = model
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"), headers=headers, timeout=timeout, transport=transport
        )

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        payload = {
            "model": self.model,
            "messages": build_messages(text, source=source, target=target, context=context, model=self.model),
            "temperature": 0.2,
            "stream": False,
        }
        try:
            resp = await self._client.post("/chat/completions", json=payload)
        except httpx.HTTPError as exc:
            raise TranslationError(f"无法连接翻译服务：{exc}") from exc
        if resp.status_code >= 400:
            raise TranslationError(f"翻译服务返回 {resp.status_code}：{resp.text[:200]}")
        try:
            content = resp.json()["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, ValueError) as exc:
            raise TranslationError("翻译服务返回格式无法解析") from exc
        return clean_output(content)

    async def aclose(self) -> None:
        await self._client.aclose()


class DeepLTranslator(Translator):
    def __init__(self, api_key: str, timeout: float = 15.0, transport: httpx.AsyncBaseTransport | None = None) -> None:
        if not api_key:
            raise TranslationError("未设置 DeepL API Key")
        # 免费版 Key 以 :fx 结尾，使用独立域名
        host = "https://api-free.deepl.com" if api_key.endswith(":fx") else "https://api.deepl.com"
        self._client = httpx.AsyncClient(
            base_url=host,
            headers={"Authorization": f"DeepL-Auth-Key {api_key}"},
            timeout=timeout,
            transport=transport,
        )

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        data: dict = {"text": [text], "target_lang": DEEPL_TARGET.get(target, target.upper())}
        if source in DEEPL_SOURCE:
            data["source_lang"] = DEEPL_SOURCE[source]
        if context:
            data["context"] = " ".join(context)
        try:
            resp = await self._client.post("/v2/translate", json=data)
        except httpx.HTTPError as exc:
            raise TranslationError(f"无法连接 DeepL：{exc}") from exc
        if resp.status_code >= 400:
            raise TranslationError(f"DeepL 返回 {resp.status_code}：{resp.text[:200]}")
        return resp.json()["translations"][0]["text"].strip()

    async def aclose(self) -> None:
        await self._client.aclose()


def secret_key_for(provider: str) -> str:
    """与 Electron 主进程保存 API Key 时使用的名称一致（见 LiveSettings.tsx 的 SECRET_KEY）。"""
    return f"translation.{provider}.apiKey"


def create_translator(cfg: TranslatorConfig, secrets: dict[str, str], timeout: float | None = None) -> Translator:
    """timeout：单次请求超时（秒），不传则用各实现的默认值（实时翻译要求快速失败）。"""
    kw = {} if timeout is None else {"timeout": timeout}
    if cfg.engine == "local":
        return OpenAICompatibleTranslator(cfg.base_url, cfg.model, **kw)
    api_key = secrets.get(secret_key_for(cfg.provider))
    if cfg.provider == "deepl":
        return DeepLTranslator(api_key or "", **kw)
    if not api_key:
        raise TranslationError("未设置云端翻译 API Key")
    return OpenAICompatibleTranslator(cfg.base_url, cfg.model, api_key, **kw)
