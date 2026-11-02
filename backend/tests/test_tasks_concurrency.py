"""并发修改任务列表（如“清除已完成”同时删除多个任务）时，保存 tasks.json 不能出错。"""

import json
import threading

import pytest
from fastapi.testclient import TestClient

from audioer_backend.schemas import NewTaskInput, Segment, TranscriptionOptions
from audioer_backend.tasks import TaskManager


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
