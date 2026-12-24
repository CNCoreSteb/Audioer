"""并发修改任务列表（如“清除已完成”同时删除多个任务）时，保存 tasks.json 不能出错。"""

import asyncio
import json
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from audioer_backend.schemas import NewTaskInput, Segment, TranscriptionOptions
from audioer_backend.tasks import RUNNING_FILE, TaskManager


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


# ---------------------------------------------------------------- 读取历史任务


def load(tmp_path):
    return TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)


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
