import json

import httpx
import pytest

from audioer_backend.schemas import TranslatorConfig
from audioer_backend.translate import (
    DeepLTranslator,
    OpenAICompatibleTranslator,
    TranslationError,
    build_messages,
    clean_output,
    create_translator,
)


def test_build_messages_includes_context_and_languages():
    msgs = build_messages("こんにちは", source="ja", target="zh", context=["前の文"])
    assert "Japanese" in msgs[0]["content"] and "Simplified Chinese" in msgs[0]["content"]
    assert "前の文" in msgs[0]["content"]
    assert msgs[-1]["content"] == "こんにちは"


def test_build_messages_uses_single_leading_system_message():
    # Qwen3.5 系聊天模板要求 system 只能出现在开头，带前文时也只能有一条
    msgs = build_messages("hi", source="en", target="zh", context=["a", "b"])
    assert [m["role"] for m in msgs] == ["system", "user"]


def test_no_think_switch_only_for_qwen3():
    assert build_messages("hi", source="en", target="zh", context=[], model="qwen3:8b")[-1]["content"] == "hi /no_think"
    assert build_messages("hi", source="en", target="zh", context=[], model="gemma-4-12b")[-1]["content"] == "hi"


def test_clean_output_strips_think_blocks_and_quotes():
    assert clean_output("<think>\nhmm\n</think>\n“你好”") == "你好"
    assert clean_output("  Hello  ") == "Hello"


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
    await tr.aclose()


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
    tr = create_translator(
        TranslatorConfig(engine="cloud", provider="openai-compatible", model="gpt"),
        {"translation.openai-compatible.apiKey": "sk"},
    )
    assert isinstance(tr, OpenAICompatibleTranslator)
    assert isinstance(create_translator(TranslatorConfig(engine="local"), {}), OpenAICompatibleTranslator)
