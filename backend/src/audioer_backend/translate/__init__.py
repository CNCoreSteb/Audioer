"""翻译：内置 llama-server、外部 OpenAI 兼容接口（Ollama / LM Studio / vLLM，或云端）与 DeepL。

OpenAI 兼容接口的提示词与参数由翻译档案（profiles.py）决定：精选模型自动套用绑定的档案，
外部服务按模型名识别（如 Index-Translate 系列用官方模板），也可在设置中手动指定。
"""

from __future__ import annotations

import logging
import re
from abc import ABC, abstractmethod
from collections.abc import Callable
from typing import TYPE_CHECKING

import httpx

from ..models.remote import is_local_network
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
    # 模型输出被截断时会留下没有结束标记的 <think>：从它到末尾都是推理内容，不能当作译文
    text = re.sub(r"<think>.*\Z", "", text, flags=re.DOTALL | re.IGNORECASE)
    end = re.search(r"</think>", text, re.IGNORECASE)
    if end is not None:  # 只有结束标记（开头的 <think> 由模板预填）：之前的都是思考内容
        text = text[end.end() :]
    text = text.strip()
    if len(text) >= 2 and _QUOTE_PAIRS.get(text[0]) == text[-1]:
        text = text[1:-1].strip()
    return text


class OpenAICompatibleTranslator(Translator):
    def __init__(
        self,
        base_url: str,
        model: str,
        api_key: str | Callable[[], str | None] | None = None,
        timeout: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,  # 测试注入
        *,
        profile: TranslationProfile | None = None,
        glossary: list[GlossaryTerm] | None = None,
        trust_env: bool | None = None,  # 默认按地址判断；访问内置服务时显式传 False，不走系统代理
        missing_key_error: str | None = None,  # 云端服务必须带 Key；本地服务可为空
    ) -> None:
        if not model:
            raise TranslationError("未配置翻译模型名称")
        self.model = model
        self.profile = profile or get_profile("generic")
        self.glossary = glossary or []
        # 每次请求时再取 Key：会话或翻译进行中更换 Key 后立即生效，也不抓住 /v1/secrets 替换前的旧字典
        self._api_key = api_key if callable(api_key) else lambda: api_key
        self._missing_key_error = missing_key_error
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            timeout=timeout,
            transport=transport,
            trust_env=not is_local_network(base_url) if trust_env is None else trust_env,
            follow_redirects=False,  # Key 只能发给用户填写的地址
        )

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        key = (self._api_key() or "").strip()
        if self._missing_key_error is not None and not key:
            raise TranslationError(self._missing_key_error)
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
            resp = await self._client.post(
                "/chat/completions", json=payload, headers={"Authorization": f"Bearer {key}"} if key else None
            )
        except UnicodeEncodeError as exc:
            raise TranslationError("API Key 含有无效字符（如全角字符或中文），请重新填写") from exc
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
    def __init__(
        self,
        api_key: str | Callable[[], str | None],
        timeout: float = 15.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not callable(api_key) and not api_key:
            raise TranslationError("未设置 DeepL API Key")
        # 每次请求时再取 Key；免费版（:fx）与 Pro 的域名也随之切换
        self._api_key = api_key if callable(api_key) else lambda: api_key
        self._client = httpx.AsyncClient(timeout=timeout, transport=transport, follow_redirects=False)

    async def translate(self, text: str, *, source: str | None, target: str, context: list[str]) -> str:
        key = (self._api_key() or "").strip()
        if not key:
            raise TranslationError("未设置 DeepL API Key")
        host = "https://api-free.deepl.com" if key.endswith(":fx") else "https://api.deepl.com"
        data: dict = {"text": [text], "target_lang": DEEPL_TARGET.get(target, target.upper())}
        if source in DEEPL_SOURCE:
            data["source_lang"] = DEEPL_SOURCE[source]
        if context:
            data["context"] = " ".join(context)
        try:
            resp = await self._client.post(
                f"{host}/v2/translate", json=data, headers={"Authorization": f"DeepL-Auth-Key {key}"}
            )
        except UnicodeEncodeError as exc:
            raise TranslationError("API Key 含有无效字符（如全角字符或中文），请重新填写") from exc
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


def _lookup(secrets: dict[str, str] | Callable[[str], str | None]) -> Callable[[str], str | None]:
    """统一密钥来源。实时 / 任务翻译传入按名称查询的函数，避免抓住 /v1/secrets 替换前的旧字典。"""
    return secrets if callable(secrets) else lambda name: secrets.get(name)


def missing_key_reason(
    cfg: TranslatorConfig, secrets: dict[str, str] | Callable[[str], str | None]
) -> str | None:
    """云端翻译当前缺少 API Key 时的原因；其他配置或已有 Key 时为 None。"""
    if cfg.engine != "cloud":
        return None
    message = "未设置 DeepL API Key" if cfg.provider == "deepl" else "未设置云端翻译 API Key"
    return None if (_lookup(secrets)(secret_key_for(cfg.provider)) or "").strip() else message


def create_translator(
    cfg: TranslatorConfig,
    secrets: dict[str, str] | Callable[[str], str | None],
    timeout: float | None = None,
    llm: LlmService | None = None,
    *,
    defer_missing_key: bool = False,
) -> Translator:
    """按配置创建翻译器；配置有误时一律抛出 TranslationError（中文原因）。

    timeout：单次请求超时（秒），不传则用各实现的默认值（实时翻译要求快速失败）。
    llm：内置推理服务（engine="builtin" 时必需）。DeepL 不支持术语表，glossary 对其无效。
    defer_missing_key：实时会话使用——Key 可能尚未由主进程下发，先创建翻译器，每次请求时再读取；
    文件任务与手动翻译不传，缺 Key 仍在这里立即报错。
    """
    # 地址与 Key 是用户手填的，HTTP 客户端在创建时就会解析它们并抛出各自的异常；
    # 调用方只处理 TranslationError，漏掉会中断转写队列或实时会话
    try:
        return _create_translator(cfg, secrets, timeout, llm, defer_missing_key)
    except UnicodeEncodeError as exc:  # 属于 ValueError，须在它之前处理
        raise TranslationError("API Key 含有无效字符（如全角字符或中文），请重新填写") from exc
    except (httpx.InvalidURL, ValueError) as exc:  # ValueError：判断是否内网时 urlsplit 拒绝的地址（如 http://[abc）
        raise TranslationError(f"翻译服务地址无效（{cfg.base_url}）：{exc}") from exc


def _create_translator(
    cfg: TranslatorConfig,
    secrets: dict[str, str] | Callable[[str], str | None],
    timeout: float | None,
    llm: LlmService | None,
    defer_missing_key: bool,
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
        return OpenAICompatibleTranslator(cfg.base_url, cfg.model, timeout=llm_timeout, profile=profile, glossary=glossary)

    missing = missing_key_reason(cfg, secrets)
    if missing is not None and not defer_missing_key:
        raise TranslationError(missing)
    name = secret_key_for(cfg.provider)
    lookup = _lookup(secrets)

    def api_key() -> str | None:
        return lookup(name)

    current = (api_key() or "").strip()
    if current:
        httpx.Headers({"Authorization": f"Bearer {current}"})  # 尽早发现无法编码的 Key；值本身不进错误信息
    if cfg.provider == "deepl":
        return DeepLTranslator(api_key, timeout=DEEPL_TIMEOUT if timeout is None else timeout)
    return OpenAICompatibleTranslator(
        cfg.base_url,
        cfg.model,
        api_key,
        timeout=llm_timeout,
        profile=profile,
        glossary=glossary,
        missing_key_error="未设置云端翻译 API Key",
    )
