"""单个任务的独立操作：改设置重新转写、重命名、整份翻译（进度、取消、失败重试、编辑冲突）。"""

import asyncio
import json
import threading
import time

import pytest

from audioer_backend import tasks as tasks_mod
from audioer_backend.models.store import COMPLETE_MARKER
from audioer_backend.schemas import Segment, Task, TranscriptionOptions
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


class FirstThenGateTranslator(FakeTranslator):
    """第一句马上完成，其余句子等放行：用于检查翻译进行中的部分进度。"""

    def __init__(self) -> None:
        super().__init__()
        self.gate = threading.Event()

    async def translate(self, text, *, source, target, context):
        if text == "第1句。":
            return await super().translate(text, source=source, target=target, context=context)
        while not self.gate.is_set():
            await asyncio.sleep(0.01)
        return await super().translate(text, source=source, target=target, context=context)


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


def done_task_with_translator(client, media):
    body = {
        "inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}],
        "options": {"language": "zh"},
        "translator": TRANSLATOR,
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


def wait_restored(client, task_id, reason, timeout=5.0):
    deadline = time.time() + timeout
    task = None
    while time.time() < deadline:
        task = get_task(client, task_id)
        if task.get("restored", {}).get("reason") == reason:
            return task
        time.sleep(0.02)
    raise AssertionError(f"task stayed {task and (task['status'], task.get('restored'))}")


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
    # 成功：重新转写前的快照与恢复提示都不保留
    saved = json.loads(state.settings.tasks_file.read_text(encoding="utf-8"))
    assert all(tasks_mod.SNAPSHOT_FIELD not in t and "restored" not in t for t in saved)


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


def test_failed_retry_restores_original_content(env):
    """重新转写失败：恢复人工编辑与翻译过的旧字幕与完成信息，并把失败原因放进 restored；
    这次用的设置保留，“重试”重做的才是刚才失败的操作。"""
    client, state, _engine, media = env
    use_translator(state, FakeTranslator())
    task = done_task_with_translator(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})
    wait_translation(client, task["id"], "done")
    edited = get_task(client, task["id"])["segments"]
    edited[0]["text"] = "人工修改"
    assert client.put(f"/v1/tasks/{task['id']}/segments", json=edited).status_code == 204
    original = get_task(client, task["id"])

    def broken_decoder(*_args, **_kwargs):
        raise RuntimeError("解码坏了")

    state.tasks._decode = broken_decoder
    other = TRANSLATOR | {"model": "other"}
    body = {"options": {"language": "ja", "prompt": "新设置"}, "translator": other}
    assert client.post(f"/v1/tasks/{task['id']}/retry", json=body).status_code == 204
    restored = wait_restored(client, task["id"], "failed")
    assert restored["status"] == "done"
    assert restored["restored"] == {"reason": "failed", "error": "解码坏了"}
    assert "error" not in restored
    assert restored["segments"] == original["segments"]
    assert restored["translation"] == original["translation"]
    for key in ("detectedLanguage", "resolvedModelId", "finishedAt", "speed", "media"):
        assert restored[key] == original[key]
    assert (restored["options"]["language"], restored["options"]["prompt"]) == ("ja", "新设置")
    assert restored["translator"]["model"] == "other"
    assert tasks_mod.SNAPSHOT_FIELD not in restored  # 快照只存在 tasks.json，不从接口暴露
    # 保存字幕修改后，本次恢复提示清除；再次恢复后开始翻译也会清除
    assert client.put(f"/v1/tasks/{task['id']}/segments", json=restored["segments"]).status_code == 204
    assert "restored" not in get_task(client, task["id"])
    assert client.post(f"/v1/tasks/{task['id']}/retry").status_code == 204
    wait_restored(client, task["id"], "failed")
    assert client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR}).status_code == 202
    assert "restored" not in wait_translation(client, task["id"], "done")


def test_cancelled_retry_restores_and_does_not_auto_translate_again(env):
    """处理中取消重新转写：恢复旧内容；恢复不是本次转写完成，不能再触发自动翻译。"""
    client, state, engine, media = env
    translator = FakeTranslator()
    use_translator(state, translator)
    body = {
        "inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}],
        "options": {"language": "zh", "translateTo": "en"},
        "translator": TRANSLATOR,
    }
    created = client.post("/v1/tasks", json=body).json()[0]
    initial = wait_translation(client, created["id"], "done")
    original = get_task(client, created["id"])
    call_count = len(translator.calls)

    original_transcribe = engine.transcribe
    gate = threading.Event()
    started = threading.Event()

    def slow_transcribe(audio, **kwargs):
        started.set()
        gate.wait(3)
        return original_transcribe(audio, **kwargs)

    engine.transcribe = slow_transcribe
    assert client.post(f"/v1/tasks/{created['id']}/retry").status_code == 204
    assert started.wait(2)
    assert client.post(f"/v1/tasks/{created['id']}/cancel").status_code == 204
    gate.set()
    restored = wait_restored(client, created["id"], "cancelled")
    assert restored["status"] == "done"
    assert restored["restored"] == {"reason": "cancelled"}
    assert restored["segments"] == original["segments"]
    assert restored["translation"] == initial["translation"]
    time.sleep(0.2)
    assert len(translator.calls) == call_count


def test_deleting_during_retry_does_not_restore_task(env):
    """重新转写期间删除任务：即使处理线程随后按取消 / 失败收尾，也不能把快照恢复成一个已删除任务。"""
    client, state, engine, media = env
    task = done_task(client, media)
    original_transcribe = engine.transcribe
    gate = threading.Event()
    started = threading.Event()

    def slow_transcribe(audio, **kwargs):
        started.set()
        gate.wait(3)
        return original_transcribe(audio, **kwargs)

    engine.transcribe = slow_transcribe
    assert client.post(f"/v1/tasks/{task['id']}/retry").status_code == 204
    assert started.wait(2)
    assert client.delete(f"/v1/tasks/{task['id']}").status_code == 204
    gate.set()
    running = state.settings.tasks_file.with_name(tasks_mod.RUNNING_FILE)
    deadline = time.time() + 2
    while running.exists() and time.time() < deadline:
        time.sleep(0.02)
    assert not running.exists()  # 处理线程已收尾；之后的队列保存也不能让任务重新出现
    assert all(t["id"] != task["id"] for t in client.get("/v1/tasks").json())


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


def test_translation_start_and_partial_progress_are_saved_while_running(env, monkeypatch):
    """桌面应用退出会强杀后端：开始状态与部分译文在翻译完成前就要已经写入 tasks.json。"""
    monkeypatch.setattr(tasks_mod, "TRANSLATION_SAVE_INTERVAL", 0.05)
    client, state, _engine, media = env
    translator = FirstThenGateTranslator()
    use_translator(state, translator)
    task = done_task(client, media)
    client.post(f"/v1/tasks/{task['id']}/translate", json={"target": "en", "translator": TRANSLATOR})

    def saved():
        return json.loads(state.settings.tasks_file.read_text(encoding="utf-8"))[0]

    deadline = time.time() + 2
    while time.time() < deadline:
        if saved().get("translation", {}).get("status") == "running":
            break
        time.sleep(0.02)
    else:
        raise AssertionError("开始翻译的状态没有落盘")

    deadline = time.time() + 2
    while time.time() < deadline:
        if state.tasks.get(task["id"]).segments[0].translation is not None:
            break
        time.sleep(0.02)
    else:
        raise AssertionError("第一句没有完成")
    deadline = time.time() + 2
    while time.time() < deadline:
        current = saved()
        if current["segments"][0].get("translation") == "[en]第1句。":
            break
        time.sleep(0.02)
    else:
        raise AssertionError("部分译文没有在翻译过程中落盘")
    assert current["translation"]["status"] == "running"  # 第二句仍被堵住，不能因为强杀丢回未开始
    translator.gate.set()
    assert wait_translation(client, task["id"], "done")["translation"]["progress"] == 1


async def test_translation_save_failure_does_not_fail_translation(tmp_path, monkeypatch):
    """磁盘暂时不可写时只记录日志：翻译协程本身仍应正常完成。"""
    monkeypatch.setattr(tasks_mod, "TRANSLATION_SAVE_INTERVAL", 0.01)
    tm = TaskManager(tmp_path / "tasks.json", engines=None, publish=lambda e: None)  # type: ignore[arg-type]
    task = Task(
        id="t1",
        file_path="a.wav",
        file_name="a.wav",
        media={"kind": "audio"},
        status="done",
        options=TranscriptionOptions(),
        segments=[Segment(id="s", start=0, end=1, text="你好")],
        created_at=0,
    )
    tm._tasks[task.id] = task

    def broken_save():
        raise OSError("磁盘已满")

    monkeypatch.setattr(tm, "_save", broken_save)
    tm.start_translation(task.id, "en", FakeTranslator())
    job = tm._translations[task.id]
    await job  # 旧实现会在 finally 中把保存异常抛出翻译协程
    assert job.exception() is None
    assert task.translation is not None and task.translation.status == "done"
    assert task.segments[0].translation == "[en]你好"
    await asyncio.sleep(0.03)  # 让定时落盘协程看到翻译已结束并退出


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
