"""并发修改任务列表（如“清除已完成”同时删除多个任务）时，保存 tasks.json 不能出错。"""

import asyncio
import json
import logging
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from audioer_backend import tasks as tasks_mod
from audioer_backend.schemas import NewTaskInput, Segment, TaskTranslation, TranscriptionOptions, TranslatorConfig
from audioer_backend.tasks import CRASHED_MESSAGE, RUNNING_FILE, SNAPSHOT_FIELD, TaskBusyError, TaskManager


class DummyEngines:
    """不执行任务（未调用 start），只测试持久化。"""


def make_manager(tmp_path, n):
    tm = TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)
    tasks = tm.create(
        [NewTaskInput(file_path=f"x{i}.wav", file_name=f"x{i}.wav", kind="audio") for i in range(n)],
        TranscriptionOptions(),
    )
    return tm, tasks


def run_parallel(fns):
    errors = []

    def wrap(fn):
        try:
            fn()
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{type(exc).__name__}: {exc}")

    threads = [threading.Thread(target=wrap, args=(fn,)) for fn in fns]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return errors


@pytest.mark.parametrize("round_", range(5))
def test_concurrent_removes_do_not_fail(tmp_path, round_):
    tm, tasks = make_manager(tmp_path, 40)
    errors = run_parallel([lambda tid=t.id: tm.remove(tid) for t in tasks])
    assert errors == []
    assert json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8")) == []
    assert not list(tmp_path.glob("*.tmp"))  # 没有残留临时文件


def test_mixed_concurrent_operations_keep_file_consistent(tmp_path):
    tm, tasks = make_manager(tmp_path, 30)
    keep = tasks[:10]
    seg = [Segment(id="s", start=0, end=1, text="hi")]
    ops = [lambda tid=t.id: tm.remove(tid) for t in tasks[10:]]
    ops += [lambda tid=t.id: tm.save_segments(tid, seg) for t in keep]
    ops += [lambda: tm.create([NewTaskInput(file_path="n.wav", file_name="n.wav", kind="audio")], TranscriptionOptions())]
    assert run_parallel(ops) == []
    saved = json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))
    assert {t["id"] for t in saved} == {t.id for t in tm.list()}
    assert len(saved) == 11
    assert all(t["segments"][0]["text"] == "hi" for t in saved if t["id"] in {k.id for k in keep})


def test_leftover_temp_files_are_cleaned_on_start(tmp_path):
    (tmp_path / "tasks.tmp").write_text("garbage")
    (tmp_path / "tasks.123.456.tmp").write_text("garbage")
    TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)
    assert not list(tmp_path.glob("*.tmp"))


def test_leftover_temp_file_cleanup_failure_does_not_prevent_start(tmp_path, monkeypatch, caplog):
    """杀毒软件等短暂占用残留临时文件时，只记录日志，后端仍能启动。"""
    leftover = tmp_path / "tasks.123.456.tmp"
    leftover.write_text("garbage")
    real_unlink = Path.unlink

    def busy_unlink(self, *args, **kwargs):
        if self == leftover:
            raise OSError("文件被占用")
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", busy_unlink)
    with caplog.at_level(logging.WARNING, logger="audioer_backend.tasks"):
        tm = TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)
    assert tm.list() == [] and leftover.exists()
    assert "清理临时文件" in caplog.text


def test_unhandled_api_error_returns_reason(tmp_path, monkeypatch):
    from audioer_backend.app import build_state, create_app
    from audioer_backend.config import Settings

    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path / "data"))
    state = build_state(Settings(), engine_loader=lambda m: None, vad_factory=lambda: None)

    def boom(_task_id):
        raise RuntimeError("磁盘写入失败")

    monkeypatch.setattr(state.tasks, "remove", boom)
    app = create_app(state, extra_allowed_clients=frozenset({"testclient"}))
    with TestClient(app, raise_server_exceptions=False) as client:
        r = client.delete("/v1/tasks/abc")
    assert r.status_code == 500
    assert r.json() == {"detail": "后端内部错误：RuntimeError: 磁盘写入失败"}


def test_retry_rechecks_active_status_before_requeueing(tmp_path, monkeypatch):
    """retry 做文件 / 模型检查时队列线程已接管任务：最终决定必须重新判断，且不能先停掉翻译。"""
    tm, (task,) = make_manager(tmp_path, 1)
    task.status = "done"
    task.segments = [Segment(id="s", start=0, end=1, text="旧字幕")]
    entered = threading.Event()
    release = threading.Event()
    stopped = []

    def slow_check(*_args):
        entered.set()
        assert release.wait(2)

    monkeypatch.setattr(tm, "_check_can_transcribe", slow_check)
    monkeypatch.setattr(tm, "_stop_translation", lambda task_id: stopped.append(task_id))
    errors = []

    def call_retry():
        try:
            tm.retry(task.id, TranscriptionOptions(language="ja"))
        except Exception as exc:  # noqa: BLE001 - 在线程外断言类型
            errors.append(exc)

    thread = threading.Thread(target=call_retry)
    thread.start()
    assert entered.wait(2)
    task.status = "preparing"  # 模拟竞态中的队列线程：retry 等待期间已接管任务
    release.set()
    thread.join(2)
    assert not thread.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], TaskBusyError)
    assert task.status == "preparing"  # 不能写回 queued，否则处理结果会覆盖这次重新排队
    assert stopped == []


# ---------------------------------------------------------------- 读取历史任务


def load(tmp_path):
    return TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)


def prepare_retry_snapshot(tmp_path, monkeypatch):
    """生成一个带完整旧内容的任务并让它进入“重新转写排队中”，返回未启动队列的管理器。"""
    media = tmp_path / "meeting.wav"
    media.write_bytes(b"fake")
    tm = TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)
    task = tm.create([NewTaskInput(file_path=str(media), file_name="meeting.wav", kind="audio")], TranscriptionOptions())[0]
    monkeypatch.setattr(tm, "_check_can_transcribe", lambda *_args: None)
    task.status = "done"
    task.progress = 1
    task.options = TranscriptionOptions(language="zh", prompt="旧设置")
    task.translator = TranslatorConfig(model="old-translator")
    task.resolved_model_id = "old-model"
    task.detected_language = "zh"
    task.segments = [Segment(id="s1", start=0, end=1, text="旧字幕", translation="old translation")]
    task.translation = TaskTranslation(status="done", target="en", progress=1)
    task.finished_at = 123456789
    task.speed = 2.5
    task.media.duration = 8.0
    tm.retry(task.id, TranscriptionOptions(language="ja", prompt="第一次修改"))
    tm.retry(task.id, TranscriptionOptions(language="en", prompt="排队中再次修改"))
    return tm, task


def assert_snapshot_restored(task):
    """prepare_retry_snapshot 中的旧内容已恢复。取消时连同设置一起恢复，失败时保留这次的设置供重试。"""
    assert task.status == "done"
    assert task.restored is not None
    assert [s.model_dump() for s in task.segments] == [
        Segment(id="s1", start=0, end=1, text="旧字幕", translation="old translation").model_dump()
    ]
    assert task.translation is not None and task.translation.status == "done"
    failed = task.restored.reason == "failed"
    assert (task.options.language, task.options.prompt) == (("en", "排队中再次修改") if failed else ("zh", "旧设置"))
    assert task.translator is not None and task.translator.model == "old-translator"
    assert task.resolved_model_id == "old-model"
    assert task.detected_language == "zh"
    assert task.finished_at == 123456789
    assert task.speed == 2.5
    assert task.media.duration == 8.0


def test_retry_snapshot_is_persisted_without_leaking_and_survives_restart(tmp_path, monkeypatch):
    tm, task = prepare_retry_snapshot(tmp_path, monkeypatch)
    assert task.status == "queued" and task.segments == [] and task.restored is None
    saved = json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))
    assert saved[0][SNAPSHOT_FIELD]["segments"][0]["text"] == "旧字幕"
    assert SNAPSHOT_FIELD not in task.dump()  # 快照只写入 tasks.json，不从接口 / 事件模型暴露

    reloaded = load(tmp_path)
    loaded = reloaded.get(task.id)
    assert loaded.status == "queued" and SNAPSHOT_FIELD not in loaded.dump()
    reloaded.cancel(task.id)
    assert_snapshot_restored(loaded)
    assert loaded.restored is not None and loaded.restored.reason == "cancelled"
    saved = json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))
    assert SNAPSHOT_FIELD not in saved[0]  # 已恢复：快照随之丢弃
    monkeypatch.setattr(reloaded, "_check_can_transcribe", lambda *_args: None)
    reloaded.retry(task.id)
    assert loaded.restored is None  # 下一次重新转写开始时清除恢复提示


def test_restoring_keeps_name_changed_during_retry(tmp_path, monkeypatch):
    tm, task = prepare_retry_snapshot(tmp_path, monkeypatch)
    tm.rename(task.id, "新名称.wav")
    tm.cancel(task.id)
    assert_snapshot_restored(task)
    assert task.file_name == "新名称.wav"


def test_stale_snapshot_of_finished_task_is_dropped(tmp_path, monkeypatch):
    """恰好在完成时保存会留下“已完成 + 快照”：不能在下一次重新转写失败时恢复成更早的内容。"""
    _tm, task = prepare_retry_snapshot(tmp_path, monkeypatch)
    file = tmp_path / "tasks.json"
    data = json.loads(file.read_text(encoding="utf-8"))
    data[0]["status"] = "done"
    data[0]["segments"] = [{"id": "new", "start": 0, "end": 1, "text": "新字幕"}]
    file.write_text(json.dumps(data), encoding="utf-8")
    reloaded = load(tmp_path)
    monkeypatch.setattr(reloaded, "_check_can_transcribe", lambda *_args: None)
    reloaded.retry(task.id)
    reloaded.cancel(task.id)
    assert [s.text for s in reloaded.get(task.id).segments] == ["新字幕"]


async def test_queue_survives_tasks_added_while_scanning(tmp_path, monkeypatch):
    """队列查找下一个任务的途中，线程池里的接口新增任务：队列协程不能因此结束。"""
    tm, _tasks = make_manager(tmp_path, 3)
    adding: list[threading.Thread] = []
    loop_thread = threading.current_thread()  # 只在队列协程的查找途中新增；保存在线程池中进行，且本来就持锁

    class Interleaved(dict):
        def values(self):
            for i, task in enumerate(super().values()):
                yield task
                if i == 0 and not adding and task.status != "queued" and threading.current_thread() is loop_thread:
                    new = [NewTaskInput(file_path="n.wav", file_name="n.wav", kind="audio")]
                    adding.append(threading.Thread(target=tm.create, args=(new, TranscriptionOptions())))
                    adding[0].start()
                    adding[0].join(0.2)  # 持锁遍历时新增会等到遍历结束，这里超时后继续

    tm._tasks = Interleaved(tm._tasks)

    def finish(task, _cancel):
        task.status = "done"

    monkeypatch.setattr(tm, "_process", finish)
    tm.start()
    try:
        for _ in range(100):
            await asyncio.sleep(0.02)
            statuses = [t.status for t in list(dict.values(tm._tasks))]  # 不经过上面的 values，以免由测试自己触发
            if statuses == ["done"] * 4:
                break
        assert adding and statuses == ["done"] * 4
    finally:
        await tm.stop()


def test_speed_counts_processed_share_not_position(tmp_path, monkeypatch):
    """开头 50 秒没有人声：第一段处理完只完成了一半，速度不能按它在文件中的结束位置计算。"""
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(tasks_mod, "time", SimpleNamespace(perf_counter=lambda: clock.now, time=time.time))

    class Engines:
        def resolve(self, *_args):
            return "m"

        def can_translate(self, _model_id):
            return False

        def is_remote(self, _model_id):
            return False

        def transcribe(self, *_args, **_kwargs):
            clock.now += 10
            return SimpleNamespace(language="zh", text="", sentences=[])

    media = tmp_path / "a.wav"
    media.write_bytes(b"fake")
    events = []
    tm = TaskManager(tmp_path / "tasks.json", Engines(), publish=events.append)
    monkeypatch.setattr(tm, "_decode", lambda *_a, **_k: np.zeros(100 * 16000, dtype=np.float32))
    monkeypatch.setattr(tm, "_vad", lambda _audio: [(50.0, 70.0), (80.0, 100.0)])
    task = tm.create([NewTaskInput(file_path=str(media), file_name="a.wav", kind="audio")], TranscriptionOptions())[0]
    tm._process(task, threading.Event())
    assert task.status == "done", task.error
    speeds = [e["task"]["speed"] for e in events if e["task"].get("speed") is not None]
    assert speeds[0] == pytest.approx(5)  # 10 秒完成了 100 秒文件的一半
    assert speeds[-1] == pytest.approx(5)


def test_interrupted_retry_is_requeued_with_snapshot(tmp_path, monkeypatch):
    """上次退出时正在处理重新转写：启动后照常重新排队，部分新字幕不能覆盖最初快照。"""
    _tm, task = prepare_retry_snapshot(tmp_path, monkeypatch)
    file = tmp_path / "tasks.json"
    data = json.loads(file.read_text(encoding="utf-8"))
    data[0]["status"] = "transcribing"
    data[0]["segments"] = [{"id": "new", "start": 0, "end": 1, "text": "新的一半"}]
    file.write_text(json.dumps(data), encoding="utf-8")
    reloaded = load(tmp_path)
    loaded = reloaded.get(task.id)
    assert loaded.status == "queued" and loaded.segments == []
    reloaded.cancel(task.id)
    assert_snapshot_restored(loaded)


def test_crashed_retry_restores_snapshot_with_crash_reason(tmp_path, monkeypatch):
    _tm, task = prepare_retry_snapshot(tmp_path, monkeypatch)
    (tmp_path / RUNNING_FILE).write_text(json.dumps({"id": task.id}), encoding="utf-8")
    loaded = load(tmp_path).get(task.id)
    assert_snapshot_restored(loaded)
    assert loaded.restored is not None
    assert (loaded.restored.reason, loaded.restored.error) == ("failed", CRASHED_MESSAGE)
    saved = json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))
    assert SNAPSHOT_FIELD not in saved[0]


def test_invalid_snapshot_does_not_drop_task_or_other_records(tmp_path):
    _tm, tasks = make_manager(tmp_path, 2)
    file = tmp_path / "tasks.json"
    data = json.loads(file.read_text(encoding="utf-8"))
    data[0][SNAPSHOT_FIELD] = {"segments": "not-a-task"}
    original = json.dumps(data)
    file.write_text(original, encoding="utf-8")
    tm = load(tmp_path)
    assert {t.id for t in tm.list()} == {t.id for t in tasks}
    assert tasks[0].id not in tm._snapshots
    (backup,) = tmp_path.glob("tasks.backup-*.json")
    assert backup.read_text(encoding="utf-8") == original


def test_invalid_record_does_not_drop_other_tasks(tmp_path):
    _tm, tasks = make_manager(tmp_path, 3)
    file = tmp_path / "tasks.json"
    data = json.loads(file.read_text(encoding="utf-8"))
    data[1]["status"] = "something-new"
    original = json.dumps(data)
    file.write_text(original, encoding="utf-8")
    tm = load(tmp_path)
    assert {t.id for t in tm.list()} == {t["id"] for t in data} - {data[1]["id"]}
    tm.remove(data[0]["id"])  # 触发保存，原文件被覆盖
    (backup,) = tmp_path.glob("tasks.backup-*.json")
    assert backup.read_text(encoding="utf-8") == original


@pytest.mark.parametrize("content", ["[{", '{"a": 1}'])
def test_unreadable_file_is_backed_up(tmp_path, content):
    (tmp_path / "tasks.json").write_text(content, encoding="utf-8")
    assert load(tmp_path).list() == []
    (backup,) = tmp_path.glob("tasks.backup-*.json")
    assert backup.read_text(encoding="utf-8") == content


def test_occupied_file_is_never_overwritten(tmp_path, monkeypatch):
    """启动时任务文件一直被其他程序占用：能备份之前不保存，否则历史任务会被空列表覆盖。"""
    _tm, tasks = make_manager(tmp_path, 2)
    file = tmp_path / "tasks.json"
    original = file.read_text(encoding="utf-8")

    def busy(*_a, **_k):
        raise PermissionError("文件被占用")

    with monkeypatch.context() as m:
        m.setattr("audioer_backend.tasks.read_text_with_retry", busy)
        m.setattr("shutil.copy2", busy)
        tm = load(tmp_path)
        assert tm.list() == []
        with pytest.raises(OSError):
            tm._save()
        assert file.read_text(encoding="utf-8") == original
    tm._save()  # 不再被占用：先备份再保存
    (backup,) = tmp_path.glob("tasks.backup-*.json")
    assert backup.read_text(encoding="utf-8") == original and json.loads(file.read_text(encoding="utf-8")) == []


def test_briefly_occupied_file_is_read_after_a_moment(tmp_path, monkeypatch):
    make_manager(tmp_path, 2)
    real, failures = Path.read_text, iter([PermissionError("占用"), PermissionError("占用")])

    def read_text(self, *a, **k):
        if self.name == "tasks.json" and (exc := next(failures, None)):
            raise exc
        return real(self, *a, **k)

    monkeypatch.setattr(Path, "read_text", read_text)
    assert len(load(tmp_path).list()) == 2
    assert not list(tmp_path.glob("tasks.backup-*"))


def test_valid_file_is_not_backed_up(tmp_path):
    make_manager(tmp_path, 2)
    assert len(load(tmp_path).list()) == 2
    assert not list(tmp_path.glob("tasks.backup-*"))


def test_task_that_crashed_backend_is_not_rerun(tmp_path):
    _tm, tasks = make_manager(tmp_path, 2)
    (tmp_path / RUNNING_FILE).write_text(json.dumps({"id": tasks[0].id}), encoding="utf-8")
    for _ in range(2):  # 第二次启动时记录已删除，仍保持失败
        status = {t.id: t for t in load(tmp_path).list()}
        assert status[tasks[0].id].status == "failed" and "意外退出" in status[tasks[0].id].error
        assert status[tasks[1].id].status == "queued"
        assert not (tmp_path / RUNNING_FILE).exists()


async def test_running_record_exists_only_while_processing(tmp_path):
    seen = []

    class Engines:
        def resolve(self, *_a):
            seen.append(json.loads((tmp_path / RUNNING_FILE).read_text(encoding="utf-8"))["id"])
            raise RuntimeError("没有模型")

    tm = TaskManager(tmp_path / "tasks.json", Engines(), publish=lambda e: None, decoder=lambda *a, **k: None, vad=lambda a: [])
    (task,) = tm.create([NewTaskInput(file_path="x.wav", file_name="x.wav", kind="audio")], TranscriptionOptions())
    tm.start()
    for _ in range(100):
        if task.status == "failed":
            break
        await asyncio.sleep(0.02)
    await tm.stop()
    assert task.status == "failed"
    assert not (tmp_path / RUNNING_FILE).exists()
    assert seen in ([], [task.id])  # 文件不存在时在 resolve 之前就失败


async def test_queue_waits_for_api_keys_after_start(tmp_path, monkeypatch):
    """桌面应用启动后端：上次没做完的任务等 API Key 下发后才开始；一直没有下发时也不会永远等下去。"""
    for timeout, deliver in ((30.0, True), (0.05, False)):
        monkeypatch.setattr("audioer_backend.tasks.SECRETS_TIMEOUT", timeout)
        tm, (task,) = make_manager(tmp_path, 1)
        tm.secrets_ready = asyncio.Event()
        tm.start()
        if deliver:
            await asyncio.sleep(0.2)
            assert task.status == "queued"
            tm.secrets_ready.set()
        for _ in range(100):
            if task.status == "failed":
                break
            await asyncio.sleep(0.02)
        await tm.stop()
        assert task.status == "failed"  # 假引擎下必然失败：说明已开始处理


@pytest.mark.parametrize("error", [OSError("磁盘已满"), UnicodeEncodeError("utf-8", "x", 0, 1, "surrogates")])
async def test_queue_survives_save_failure(tmp_path, monkeypatch, error):
    """处理完一个任务后保存失败（磁盘已满等）：后面的任务照常处理。"""
    tm, tasks = make_manager(tmp_path, 2)
    monkeypatch.setattr(tm, "_save", lambda: (_ for _ in ()).throw(error))
    tm.start()
    for _ in range(100):
        if all(t.status == "failed" for t in tasks):
            break
        await asyncio.sleep(0.02)
    assert [t.status for t in tasks] == ["failed", "failed"]  # DummyEngines 无法处理
    monkeypatch.undo()
    await tm.stop()
