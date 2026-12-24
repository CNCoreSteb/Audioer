"""翻译：内置 llama-server、外部 OpenAI 兼容接口（Ollama / LM Studio / vLLM，或云端）与 DeepL。

OpenAI 兼容接口的提示词与参数由翻译档案（profiles.py）决定：精选模型自动套用绑定的档案，
外部服务按模型名识别（如 Index-Translate 系列用官方模板），也可在设置中手动指定。
"""

from __future__ import annotations

import logging
import re
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING

import httpx

from ..schemas import TranslatorConfig
from .profiles import GlossaryTerm, PromptInput, TranslationProfile, get_profile, match_profile, relevant_terms

if TYPE_CHECKING:
    from ..llm.service import LlmService
    from ..llm.server import Endpoint, LlamaServer

log = logging.getLogger(__name__)

DEEPL_TARGET = {"zh": "ZH-HANS", "en": "EN-US", "ja": "JA"}
DEEPL_SOURCE = {"zh": "ZH", "en": "EN", "ja": "JA"}
# 单次请求默认超时（秒）：实时翻译要求快速失败；文件任务翻译由调用方传入更长的超时
OPENAI_TIMEOUT = 20.0
DEEPL_TIMEOUT = 15.0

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


def clean_output(text: str) -> str:
    """去掉思考过程（含未闭合的 <think> 开头）、包裹引号和多余空白。"""
    text = _THINK.sub("", text)
    if "</think>" in text:  # 只有结束标记：之前的都是思考内容
        text = text.split("</think>", 1)[1]
    text = text.strip().removeprefix("<think>").strip()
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
        *,
        profile: TranslationProfile | None = None,
        glossary: list[GlossaryTerm] | None = None,
        trust_env: bool = True,  # 访问内置服务（回环地址）时为 False，不走系统代理
    ) -> None:
        if not model:
            raise TranslationError("未配置翻译模型名称")
        self.model = model
        self.profile = profile or get_profile("generic")
        self.glossary = glossary or []
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"), headers=headers, timeout=timeout, transport=transport, trust_env=trust_env
        )

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        prompt = PromptInput(
            text=text,
            source=source,
            target=target,
            context=context,
            glossary=relevant_terms(text, self.glossary),
            model=self.model,
        )
        payload = {
            "model": self.model,
            "messages": self.profile.build(prompt),
            "temperature": self.profile.temperature,
            "max_tokens": self.profile.max_tokens,
            "stream": False,
            **self.profile.request_extra,
        }
        try:
            resp = await self._client.post("/chat/completions", json=payload)
        except (httpx.HTTPError, httpx.InvalidURL) as exc:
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


class BuiltinTranslator(Translator):
    """经内置 llama-server 翻译：首次翻译时启动服务（或切换到该模型），服务重启后地址变化则重建连接。"""

    def __init__(
        self,
        server: LlamaServer,
        model_id: str,
        *,
        profile_override: str | None = None,
        glossary: list[GlossaryTerm] | None = None,
        timeout: float = 20.0,
    ) -> None:
        self._server = server
        self.model_id = model_id
        self._profile_override = profile_override
        self._glossary = glossary or []
        self._timeout = timeout
        self._inner: OpenAICompatibleTranslator | None = None
        self._endpoint: Endpoint | None = None

    async def warmup(self) -> None:
        """提前启动服务并加载模型，避免第一句翻译等待加载（失败只记录，翻译时会再报错）。"""
        from ..llm.server import LlmServerError

        try:
            await self._server.ensure(self.model_id)
        except LlmServerError as exc:
            log.warning("预加载翻译模型失败：%s", exc)

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        from ..llm.server import LlmServerError

        try:
            # 请求期间占用服务：别处要换用另一个模型时会等这次请求结束，不会中途结束进程
            async with self._server.lease(self.model_id) as endpoint:
                if self._inner is None or endpoint != self._endpoint:
                    if self._inner is not None:
                        await self._inner.aclose()
                    self._inner = OpenAICompatibleTranslator(
                        endpoint.base_url,
                        endpoint.model,
                        endpoint.api_key,
                        timeout=self._timeout,
                        profile=get_profile(self._profile_override or endpoint.profile),
                        glossary=self._glossary,
                        trust_env=False,
                    )
                    self._endpoint = endpoint
                return await self._inner.translate(text, source=source, target=target, context=context)
        except LlmServerError as exc:
            raise TranslationError(str(exc)) from exc

    async def aclose(self) -> None:
        if self._inner is not None:
            await self._inner.aclose()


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


def create_translator(
    cfg: TranslatorConfig,
    secrets: dict[str, str],
    timeout: float | None = None,
    llm: LlmService | None = None,
) -> Translator:
    """按配置创建翻译器；配置有误时一律抛出 TranslationError（中文原因）。

    timeout：单次请求超时（秒），不传则用各实现的默认值（实时翻译要求快速失败）。
    llm：内置推理服务（engine="builtin" 时必需）。DeepL 不支持术语表，glossary 对其无效。
    """
    # 地址与 Key 是用户手填的，HTTP 客户端在创建时就会解析它们并抛出各自的异常；
    # 调用方只处理 TranslationError，漏掉会中断转写队列或实时会话
    try:
        return _create_translator(cfg, secrets, timeout, llm)
    except httpx.InvalidURL as exc:
        raise TranslationError(f"翻译服务地址无效（{cfg.base_url}）：{exc}") from exc
    except UnicodeEncodeError as exc:
        raise TranslationError("API Key 含有无效字符（如全角字符或中文），请重新填写") from exc


def _create_translator(
    cfg: TranslatorConfig, secrets: dict[str, str], timeout: float | None, llm: LlmService | None
) -> Translator:
    llm_timeout = OPENAI_TIMEOUT if timeout is None else timeout
    glossary = [GlossaryTerm(g.source, g.target) for g in cfg.glossary]
    override = None if cfg.profile == "auto" else cfg.profile
    if cfg.engine == "builtin":
        if llm is None:
            raise TranslationError("内置推理服务不可用")
        if not cfg.model_id:
            raise TranslationError("未选择内置翻译模型")
        from ..llm.server import LlmServerError

        try:
            llm.server.check(cfg.model_id)  # 尽早报告“未安装”等问题
        except LlmServerError as exc:
            raise TranslationError(str(exc)) from exc
        return BuiltinTranslator(
            llm.server, cfg.model_id, profile_override=override, glossary=glossary, timeout=llm_timeout
        )

    profile = get_profile(override or match_profile(cfg.model))
    if cfg.engine == "local":
        return OpenAICompatibleTranslator(
            cfg.base_url, cfg.model, timeout=llm_timeout, profile=profile, glossary=glossary
        )
    api_key = secrets.get(secret_key_for(cfg.provider))
    if cfg.provider == "deepl":
        return DeepLTranslator(api_key or "", timeout=DEEPL_TIMEOUT if timeout is None else timeout)
    if not api_key:
        raise TranslationError("未设置云端翻译 API Key")
    return OpenAICompatibleTranslator(
        cfg.base_url, cfg.model, api_key, timeout=llm_timeout, profile=profile, glossary=glossary
    )
