"""单个任务的独立操作：改设置重新转写、重命名、整份翻译（进度、取消、失败重试、编辑冲突）。"""

import asyncio
import json
import threading
import time

import pytest

from audioer_backend import tasks as tasks_mod
from audioer_backend.models.store import COMPLETE_MARKER
from audioer_backend.schemas import Task, TranscriptionOptions
from audioer_backend.tasks import TaskManager
from audioer_backend.translate import TranslationError

from .fakes import FakeTranslator
from .test_api import env, wait_for  # noqa: F401 - 复用 API 测试环境（假引擎 / 假解码）

TRANSLATOR = {"engine": "local", "provider": "openai-compatible", "baseUrl": "http://127.0.0.1:1/v1", "model": "m"}


class GatedTranslator(FakeTranslator):
    """放行前一直等待，用于在翻译进行中检查状态。"""

    def __init__(self) -> None:
        super().__init__()
        self.gate = threading.Event()
        self.closed = False

    async def translate(self, text, *, source, target, context):
        while not self.gate.is_set():
            await asyncio.sleep(0.01)
        return await super().translate(text, source=source, target=target, context=context)

    async def aclose(self) -> None:
        self.closed = True


class FlakyTranslator(FakeTranslator):
    """前 failures 次调用失败。"""

    def __init__(self, failures: int) -> None:
        super().__init__()
        self.failures = failures
        self.attempts = 0

    async def translate(self, text, *, source, target, context):
        self.attempts += 1
        if self.attempts <= self.failures:
            raise TranslationError("服务暂时不可用")
        return await super().translate(text, source=source, target=target, context=context)


@pytest.fixture(autouse=True)
def no_retry_delay(monkeypatch):
    monkeypatch.setattr(tasks_mod, "TRANSLATE_RETRY_DELAY", 0)


def done_task(client, media, language="zh"):
    body = {
        "inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}],
        "options": {"language": language},
    }
    created = client.post("/v1/tasks", json=body).json()
    return wait_for(client, created[0]["id"], "done")


def get_task(client, task_id):
    return next(t for t in client.get("/v1/tasks").json() if t["id"] == task_id)


def wait_translation(client, task_id, status, timeout=5.0):
    deadline = time.time() + timeout
    task = None
    while time.time() < deadline:
        task = get_task(client, task_id)
        if task.get("translation", {}).get("status") == status:
            return task
        time.sleep(0.02)
    raise AssertionError(f"translation stayed {task and task.get('translation')}")


def use_translator(state, translator):
    state.translator_factory = lambda cfg, secrets, timeout=None: translator


# ---------------------------------------------------------------- 重新转写 / 重命名


def test_retry_with_new_options_only_changes_that_task(env):
    client, state, engine, media = env
    a = done_task(client, media)
    b = done_task(client, media)
    opts = {"language": "ja", "prompt": "用语表", "wordTimestamps": False}
    assert client.post(f"/v1/tasks/{a['id']}/retry", json={"options": opts}).status_code == 204
    task = wait_for(client, a["id"], "done")
    assert task["options"]["language"] == "ja"
    assert task["options"]["prompt"] == "用语表"
    assert engine.calls[-1]["language"] == "ja"
    # 其它任务的设置不受影响
    assert get_task(client, b["id"])["options"]["language"] == "zh"


def test_retry_without_body_keeps_options_and_clears_translation(env):
    client, state, _engine, media = env
    use_translator(state, FakeTranslator())
    task = done_task(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    wait_translation(client, task["id"], "done")
    assert client.post(f"/v1/tasks/{task['id']}/retry").status_code == 204
    again = wait_for(client, task["id"], "done")
    assert again["options"]["language"] == "zh"
    assert "translation" not in again
    assert all("translation" not in s for s in again["segments"])


@pytest.mark.parametrize("problem", ["model", "file", "no-recording"])
def test_retry_that_cannot_run_keeps_the_result(env, tmp_path, problem):
    """模型已移除、原文件不在了、没有录音的实时记录：拒绝重新转写，人工修改过的字幕不能丢。"""
    client, _state, _engine, media = env
    source = tmp_path / "source.wav"
    source.write_bytes(media.read_bytes())
    task = done_task(client, source)
    edited = [{**s, "text": "人工修改"} for s in task["segments"]]
    assert client.put(f"/v1/tasks/{task['id']}/segments", json=edited).status_code == 204
    body = {"options": {"language": "zh"}}
    if problem == "model":
        body["options"]["modelId"] = "custom-removed"
    elif problem == "file":
        source.unlink()
    else:
        imported = {"fileName": "live.webm", "duration": 1, "language": "zh", "segments": edited}
        task = client.post("/v1/tasks/import", json=imported).json()
    before = get_task(client, task["id"])
    resp = client.post(f"/v1/tasks/{task['id']}/retry", json=body)
    assert resp.status_code == 409 and "custom-removed" not in resp.json()["detail"]
    after = get_task(client, task["id"])
    assert after == before and after["segments"][0]["text"] == "人工修改"


def test_retry_active_task_is_rejected(env):
    client, state, _engine, media = env
    task = done_task(client, media)
    state.tasks.get(task["id"]).status = "transcribing"
    assert client.post(f"/v1/tasks/{task['id']}/retry").status_code == 409


def test_rename_task(env):
    client, state, _engine, media = env
    task = done_task(client, media)
    res = client.patch(f"/v1/tasks/{task['id']}", json={"fileName": "  周会记录  "})
    assert res.status_code == 200
    assert res.json()["fileName"] == "周会记录"
    saved = json.loads(state.settings.tasks_file.read_text(encoding="utf-8"))
    assert saved[0]["fileName"] == "周会记录"
    assert client.patch(f"/v1/tasks/{task['id']}", json={"fileName": "   "}).status_code == 400
    assert client.patch(f"/v1/tasks/{task['id']}", json={"fileName": ""}).status_code == 422
    assert client.patch("/v1/tasks/nope", json={"fileName": "x"}).status_code == 404


# ---------------------------------------------------------------- 翻译


def test_translate_task_fills_translations_with_context(env):
    client, state, _engine, media = env
    translator = FakeTranslator()
    use_translator(state, translator)
    task = done_task(client, media)
    res = client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    assert res.status_code == 202
    done = wait_translation(client, task["id"], "done")
    assert done["translation"]["target"] == "en"
    assert done["translation"]["progress"] == 1
    assert [s["translation"] for s in done["segments"]] == ["[en]第1句。", "[en]第2句。"]
    calls = {c[0]: c for c in translator.calls}
    assert calls["第2句。"][1] == "zh"  # 源语言取识别结果
    assert calls["第2句。"][3] == ["第1句。"]  # 前文作为上下文
    # 落盘，重新加载后仍在
    saved = json.loads(state.settings.tasks_file.read_text(encoding="utf-8"))
    assert saved[0]["translation"]["status"] == "done"
    assert saved[0]["segments"][0]["translation"] == "[en]第1句。"


def test_translate_requires_finished_task_and_valid_config(env):
    client, state, _engine, media = env
    use_translator(state, FakeTranslator())
    task = done_task(client, media)
    state.tasks.get(task["id"]).status = "queued"
    res = client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    assert res.status_code == 409
    # 云端未配置 Key：使用真实工厂，返回 400 与原因
    from audioer_backend.translate import create_translator

    state.translator_factory = create_translator
    state.tasks.get(task["id"]).status = "done"
    cloud = TRANSLATOR | {"engine": "cloud"}
    res = client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": cloud})
    assert res.status_code == 400
    assert "API Key" in res.json()["detail"]


def test_editing_is_rejected_while_translating_and_cancel_keeps_partial(env):
    client, state, _engine, media = env
    translator = GatedTranslator()
    use_translator(state, translator)
    task = done_task(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "ja", "translator": TRANSLATOR})
    running = wait_translation(client, task["id"], "running")
    assert running["translation"]["progress"] == 0
    # 翻译中：保存编辑与重复翻译都被拒绝
    res = client.put(f"/v1/tasks/{task['id']}/segments", json=running["segments"])
    assert res.status_code == 409
    res = client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "ja", "translator": TRANSLATOR})
    assert res.status_code == 409
    # 手动写入一句“已完成”的译文，模拟取消前已翻译的部分
    state.tasks.get(task["id"]).segments[0].translation = "途中"
    assert client.post(f"/v1/tasks/{task['id']}/translate/cancel").status_code == 204
    cancelled = wait_translation(client, task["id"], "cancelled")
    assert cancelled["segments"][0]["translation"] == "途中"
    assert translator.closed
    # 取消后可以继续编辑
    assert client.put(f"/v1/tasks/{task['id']}/segments", json=cancelled["segments"]).status_code == 204


def test_transient_failures_are_retried(env):
    client, state, _engine, media = env
    translator = FlakyTranslator(failures=2)  # 每句最多尝试 3 次
    use_translator(state, translator)
    task = done_task(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    done = wait_translation(client, task["id"], "done")
    assert all(s["translation"].startswith("[en]") for s in done["segments"])


def test_persistent_failure_stops_with_reason(env):
    client, state, _engine, media = env
    use_translator(state, FlakyTranslator(failures=100))
    task = done_task(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    failed = wait_translation(client, task["id"], "failed")
    assert failed["translation"]["error"] == "服务暂时不可用"


def test_remove_and_retry_cancel_running_translation(env):
    client, state, _engine, media = env
    translator = GatedTranslator()
    use_translator(state, translator)
    a = done_task(client, media)
    client.post(f"/v1/tasks/{a['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    wait_translation(client, a["id"], "running")
    assert client.post(f"/v1/tasks/{a['id']}/retry").status_code == 204
    again = wait_for(client, a["id"], "done")
    assert "translation" not in again
    deadline = time.time() + 2
    while not translator.closed and time.time() < deadline:
        time.sleep(0.02)
    assert translator.closed  # 翻译协程已结束

    translator2 = GatedTranslator()
    use_translator(state, translator2)
    client.post(f"/v1/tasks/{a['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    wait_translation(client, a["id"], "running")
    assert client.delete(f"/v1/tasks/{a['id']}").status_code == 204
    deadline = time.time() + 2
    while not translator2.closed and time.time() < deadline:
        time.sleep(0.02)
    assert translator2.closed
    assert all(t["id"] != a["id"] for t in client.get("/v1/tasks").json())


def test_interrupted_translation_is_marked_cancelled_on_load(tmp_path):
    task = Task(
        id="t1",
        file_path="a.wav",
        file_name="a.wav",
        media={"kind": "audio"},
        status="done",
        options=TranscriptionOptions(),
        segments=[{"id": "s", "start": 0, "end": 1, "text": "hi", "translation": "嗨"}],
        created_at=0,
        translation={"status": "running", "target": "zh", "progress": 0.5},
    )
    path = tmp_path / "tasks.json"
    path.write_text(json.dumps([task.dump()]), encoding="utf-8")
    tm = TaskManager(path, engines=None, publish=lambda e: None)  # type: ignore[arg-type]
    loaded = tm.get("t1")
    assert loaded.translation.status == "cancelled"
    assert loaded.segments[0].translation == "嗨"


# ---------------------------------------------------------------- 转写后自动翻译


def queue_task(client, media, options, translator=TRANSLATOR):
    body = {"inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}], "options": options}
    if translator is not None:
        body["translator"] = translator
    return client.post("/v1/tasks", json=body).json()[0]


def test_auto_translate_after_transcription_uses_translator_from_request(env):
    client, state, _engine, media = env
    translator = FakeTranslator()
    configs = []

    def factory(cfg, secrets, timeout=None):
        configs.append(cfg)
        return translator

    state.translator_factory = factory
    task = queue_task(client, media, {"language": "zh", "translateTo": "ja"})
    assert task["options"]["translateTo"] == "ja"
    assert task["translator"]["baseUrl"] == TRANSLATOR["baseUrl"]  # 记下加入队列时的翻译服务
    done = wait_translation(client, task["id"], "done")
    assert done["translation"]["target"] == "ja"
    assert [s["translation"] for s in done["segments"]] == ["[ja]第1句。", "[ja]第2句。"]
    assert configs[0].base_url == TRANSLATOR["baseUrl"]
    assert translator.closed


def test_auto_translate_skips_same_language_and_no_target(env):
    client, state, _engine, media = env
    translator = FakeTranslator()
    use_translator(state, translator)
    same = queue_task(client, media, {"language": "zh", "translateTo": "zh"})  # 识别结果已是中文
    plain = queue_task(client, media, {"language": "zh"})
    for t in (same, plain):
        assert "translation" not in wait_for(client, t["id"], "done")
    time.sleep(0.1)
    assert translator.calls == []


def test_auto_translate_skipped_only_when_whisper_output_english(env):
    client, state, engine, media = env
    translator = FakeTranslator()
    use_translator(state, translator)
    # 不支持直接翻译的模型（turbo）：task="translate" 按普通转写处理，仍自动翻译
    opts = {"language": "zh", "task": "translate"}
    fallback = queue_task(client, media, opts | {"modelId": "whisper-large-v3-turbo", "translateTo": "en"})
    assert wait_translation(client, fallback["id"], "done")["translation"]["target"] == "en"
    # 支持直接翻译的模型已输出英文：不再翻译
    d = state.store.dir_for("whisper-large-v3")
    d.mkdir(parents=True)
    (d / COMPLETE_MARKER).write_text("ok")
    direct = queue_task(client, media, opts | {"modelId": "whisper-large-v3", "translateTo": "ja"})
    assert "translation" not in wait_for(client, direct["id"], "done")
    assert engine.calls[-1]["task"] == "translate"


def test_auto_translate_reports_translator_error(env):
    client, state, _engine, media = env

    def factory(cfg, secrets, timeout=None):
        raise TranslationError("尚未下载翻译模型")

    state.translator_factory = factory
    task = queue_task(client, media, {"language": "zh", "translateTo": "en"})
    failed = wait_translation(client, task["id"], "failed")
    assert failed["translation"]["error"] == "尚未下载翻译模型"
    assert failed["status"] == "done"  # 转写结果不受影响
    # 没有传翻译服务（旧客户端）
    missing = queue_task(client, media, {"language": "zh", "translateTo": "en"}, translator=None)
    assert wait_translation(client, missing["id"], "failed")["translation"]["error"] == "未指定翻译服务"


def test_retry_updates_translator_for_auto_translate(env):
    client, state, _engine, media = env
    configs = []

    def factory(cfg, secrets, timeout=None):
        configs.append(cfg)
        return FakeTranslator()

    state.translator_factory = factory
    task = queue_task(client, media, {"language": "zh", "translateTo": "en"})
    wait_translation(client, task["id"], "done")
    other = TRANSLATOR | {"model": "other"}
    assert client.post(f"/v1/tasks/{task['id']}/retry", json={"translator": other}).status_code == 204
    wait_for(client, task["id"], "done")
    again = wait_translation(client, task["id"], "done")
    assert again["translator"]["model"] == "other"
    assert configs[-1].model == "other"
