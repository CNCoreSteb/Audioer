import json

import httpx
import pytest

from audioer_backend.schemas import GlossaryEntry, TranslatorConfig
from audioer_backend.translate import (
    DeepLTranslator,
    OpenAICompatibleTranslator,
    TranslationError,
    clean_output,
    create_translator,
)
from audioer_backend.translate.profiles import GlossaryTerm, PromptInput, build_generic


def generic(text, source, target, context, model="", glossary=()):
    return build_generic(PromptInput(text, source, target, context, list(glossary), model))


def test_generic_prompt_includes_context_and_languages():
    msgs = generic("こんにちは", "ja", "zh", ["前の文"])
    assert "Japanese" in msgs[0]["content"] and "Simplified Chinese" in msgs[0]["content"]
    assert "前の文" in msgs[0]["content"]
    assert msgs[-1]["content"] == "こんにちは"


def test_generic_prompt_uses_single_leading_system_message():
    # Qwen3.5 系聊天模板要求 system 只能出现在开头，带前文时也只能有一条
    msgs = generic("hi", "en", "zh", ["a", "b"], glossary=[GlossaryTerm("hi", "嗨")])
    assert [m["role"] for m in msgs] == ["system", "user"]
    assert "hi → 嗨" in msgs[0]["content"]


def test_no_think_switch_only_for_qwen3():
    assert generic("hi", "en", "zh", [], model="qwen3:8b")[-1]["content"] == "hi /no_think"
    assert generic("hi", "en", "zh", [], model="gemma-4-12b")[-1]["content"] == "hi"


def test_clean_output_strips_think_blocks_and_quotes():
    assert clean_output("<think>\nhmm\n</think>\n“你好”") == "你好"
    assert clean_output("  Hello  ") == "Hello"
    # 只有结束标记（开头的 <think> 由模板预填）时，之前的内容都是思考过程
    assert clean_output("hmm\n</think>\n你好") == "你好"


def test_clean_output_drops_unclosed_think_block():
    # 输出被截断时，未闭合标记之后全是推理内容；一点正文都没有就返回空
    assert clean_output("<think>推理到一半") == ""
    assert clean_output("<THINK>推理到一半") == ""
    assert clean_output("<think>先想</think>译文\n<think>又开始推理") == "译文"


async def test_openai_compatible_translator_posts_chat_completion():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"choices": [{"message": {"content": "<think></think>你好"}}]})

    tr = OpenAICompatibleTranslator("http://x/v1/", "qwen3:8b", api_key="k", transport=httpx.MockTransport(handler))
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    assert seen["url"] == "http://x/v1/chat/completions"
    assert seen["auth"] == "Bearer k"
    assert seen["body"]["model"] == "qwen3:8b"
    assert seen["body"]["temperature"] == 0.2  # 通用档案
    await tr.aclose()


def test_openai_compatible_translator_bypasses_proxy_for_local_network(monkeypatch):
    """本机与内网翻译服务不走系统代理；云端公网地址仍按系统设置走代理。"""
    created = []

    class Client:
        def __init__(self, **kwargs):
            created.append(kwargs)

    monkeypatch.setattr("audioer_backend.translate.httpx.AsyncClient", Client)
    OpenAICompatibleTranslator("http://127.0.0.1:11434/v1", "m")
    assert created[-1]["trust_env"] is False
    create_translator(TranslatorConfig(engine="local", base_url="http://nas.local:8000/v1"), {})
    assert created[-1]["trust_env"] is False

    secrets = {"translation.openai-compatible.apiKey": "sk"}
    cfg = TranslatorConfig(engine="cloud", base_url="http://192.168.1.10/v1", model="m")
    create_translator(cfg, secrets)
    assert created[-1]["trust_env"] is False

    create_translator(cfg.model_copy(update={"base_url": "https://api.openai.com/v1"}), secrets)
    assert created[-1]["trust_env"] is True


@pytest.mark.parametrize("engine", ["local", "cloud"])
@pytest.mark.parametrize("base_url", ["http://[abc/v1", "http://127.0.0.1:abc/v1"])
def test_create_translator_reports_invalid_address(engine, base_url):
    """地址写错时一律是 TranslationError：调用方只处理它，其他异常会中断转写队列或实时会话。"""
    cfg = TranslatorConfig(engine=engine, base_url=base_url, model="m")
    with pytest.raises(TranslationError, match="地址无效"):
        create_translator(cfg, {"translation.openai-compatible.apiKey": "sk"})


async def test_openai_cloud_key_is_read_for_each_request():
    keys = {"translation.openai-compatible.apiKey": "first"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization"))
        return httpx.Response(200, json={"choices": [{"message": {"content": "你好"}}]})

    cfg = TranslatorConfig(engine="cloud", base_url="http://x/v1", model="gpt")
    tr = create_translator(cfg, lambda name: keys.get(name), defer_missing_key=True)
    tr._client._transport = httpx.MockTransport(handler)  # 测试：替换为假服务
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    keys["translation.openai-compatible.apiKey"] = "second"
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    assert seen == ["Bearer first", "Bearer second"]
    await tr.aclose()


async def test_cloud_key_may_arrive_after_translator_is_created():
    keys: dict[str, str] = {}
    cfg = TranslatorConfig(engine="cloud", base_url="http://x/v1", model="gpt")
    tr = create_translator(cfg, lambda name: keys.get(name), defer_missing_key=True)
    with pytest.raises(TranslationError, match="未设置云端翻译 API Key"):
        await tr.translate("Hello", source="en", target="zh", context=[])

    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization"))
        return httpx.Response(200, json={"choices": [{"message": {"content": "你好"}}]})

    tr._client._transport = httpx.MockTransport(handler)
    keys["translation.openai-compatible.apiKey"] = "late"
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    assert seen == ["Bearer late"]
    await tr.aclose()


async def test_deepl_key_is_read_for_each_request_and_host_follows_key():
    keys = {"translation.deepl.apiKey": "pro-key"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), request.headers.get("authorization")))
        return httpx.Response(200, json={"translations": [{"text": "你好"}]})

    tr = create_translator(
        TranslatorConfig(engine="cloud", provider="deepl"), lambda name: keys.get(name), defer_missing_key=True
    )
    tr._client._transport = httpx.MockTransport(handler)
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    keys["translation.deepl.apiKey"] = "free-key:fx"
    assert await tr.translate("Hello", source="en", target="zh", context=[]) == "你好"
    assert seen == [
        ("https://api.deepl.com/v2/translate", "DeepL-Auth-Key pro-key"),
        ("https://api-free.deepl.com/v2/translate", "DeepL-Auth-Key free-key:fx"),
    ]
    await tr.aclose()


async def test_index_translate_profile_is_detected_from_model_name():
    """外部服务的模型名含 Index-Translate 时自动套用官方模板：单条中文 user 指令、温度 0、关闭思考。"""
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"choices": [{"message": {"content": "Hello"}}]})

    cfg = TranslatorConfig(
        engine="local",
        model="hf.co/IndexTeam/Index-Translate-2B-GGUF:Q4_K_M",
        glossary=[GlossaryEntry(source="千问", target="Qwen"), GlossaryEntry(source="无关", target="x")],
    )
    tr = create_translator(cfg, {})
    assert isinstance(tr, OpenAICompatibleTranslator) and tr.profile.id == "index-translate"
    tr._client._transport = httpx.MockTransport(handler)  # 测试：替换为假服务
    assert await tr.translate("千问很好", source="zh", target="en", context=["上一句"]) == "Hello"
    body = seen["body"]
    assert [m["role"] for m in body["messages"]] == ["user"]
    content = body["messages"][0]["content"]
    assert "请将以下中文文本翻译成英语" in content and "【源文】\n千问很好" in content
    # 只带原文中出现的术语；术语为硬性要求、前文为注意事项，按顺序编号
    assert "1. 【硬性要求】专名/术语对照: 千问→Qwen\n2. 【注意】" in content and "无关" not in content
    assert body["temperature"] == 0.0
    assert body["chat_template_kwargs"] == {"enable_thinking": False}
    await tr.aclose()


def test_profile_can_be_forced_for_external_models():
    cfg = TranslatorConfig(engine="local", model="my-alias", profile="index-translate")
    assert create_translator(cfg, {}).profile.id == "index-translate"  # type: ignore[attr-defined]
    assert create_translator(TranslatorConfig(engine="local", model="my-alias"), {}).profile.id == "generic"  # type: ignore[attr-defined]


async def test_openai_compatible_translator_reports_http_errors():
    tr = OpenAICompatibleTranslator(
        "http://x/v1", "m", transport=httpx.MockTransport(lambda r: httpx.Response(404, text="model not found"))
    )
    with pytest.raises(TranslationError, match="404"):
        await tr.translate("Hello", source="en", target="zh", context=[])


async def test_deepl_uses_free_host_and_language_codes():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"translations": [{"text": "你好"}]})

    tr = DeepLTranslator("abc:fx", transport=httpx.MockTransport(handler))
    assert await tr.translate("Hello", source="en", target="zh", context=["Hi"]) == "你好"
    assert seen["url"].startswith("https://api-free.deepl.com/v2/translate")
    assert seen["body"]["target_lang"] == "ZH-HANS"
    assert seen["body"]["source_lang"] == "EN"


def test_create_translator_requires_cloud_key():
    with pytest.raises(TranslationError):
        create_translator(TranslatorConfig(engine="cloud", provider="openai-compatible", model="gpt"), {})
    with pytest.raises(TranslationError, match="DeepL"):
        create_translator(TranslatorConfig(engine="cloud", provider="deepl"), {})
    tr = create_translator(
        TranslatorConfig(engine="cloud", provider="openai-compatible", model="gpt"),
        {"translation.openai-compatible.apiKey": "sk"},
    )
    assert isinstance(tr, OpenAICompatibleTranslator)
    assert isinstance(create_translator(TranslatorConfig(engine="local"), {}), OpenAICompatibleTranslator)
