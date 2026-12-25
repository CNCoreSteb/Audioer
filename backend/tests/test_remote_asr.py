"""外部语音识别服务：请求内容、返回格式的降级、时间戳、出错提示、取消，以及登记与接口。"""

import json
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from audioer_backend import tasks as tasks_mod
from audioer_backend.app import build_state, create_app
from audioer_backend.audio import SAMPLE_RATE
from audioer_backend.chunking import TimedSentence
from audioer_backend.config import Settings
from audioer_backend.engines import openai_engine
from audioer_backend.engines.base import AsrEngine, EngineResult
from audioer_backend.engines.manager import EngineManager, InferenceCancelled, NoModelError
from audioer_backend.engines.openai_engine import RemoteAsrEngine, RemoteAsrError, parse_result
from audioer_backend.live import LiveSession
from audioer_backend.models.custom import CustomModelError
from audioer_backend.models.remote import is_local_network, model_id, normalize_base_url, secret_name
from audioer_backend.models.store import COMPLETE_MARKER, ModelStore
from audioer_backend.schemas import LiveConfig, LiveTranslation, NewTaskInput, TranscriptionOptions
from audioer_backend.tasks import TaskManager, sentences_to_segments

from .fakes import EnergyVad, FakeEngine, silence, to_pcm16, tone

AUDIO = tone(4.0)
TEXT = "你好，世界。今天开会。"
SEGMENTS = [{"start": 0.0, "end": 2.0, "text": "你好，世界。今"}, {"start": 2.0, "end": 4.0, "text": "天开会。"}]
WORDS = [
    {"word": w, "start": i * 0.5, "end": i * 0.5 + 0.5} for i, w in enumerate(["你好", "世界", "今天", "开会"])
]


def form(request: httpx.Request) -> dict:
    """解析 multipart 表单中的文字字段（同名字段合并为列表）。"""
    out: dict = {}
    for name, value in re.findall(rb'name="([^"]+)"\r\n\r\n(.*?)\r\n--', request.content, re.DOTALL):
        out.setdefault(name.decode(), []).append(value.decode())
    return {k: v if k.endswith("[]") else v[0] for k, v in out.items()}


class Service:
    """假的服务：responder 按表单内容返回响应，记录每次请求。"""

    def __init__(self, responder) -> None:
        self.requests: list[httpx.Request] = []
        self.forms: list[dict] = []
        self.responder = responder

    def __call__(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        self.forms.append(form(request))
        out = self.responder(self.forms[-1])
        if isinstance(out, Exception):
            raise out
        return out if isinstance(out, httpx.Response) else httpx.Response(200, json=out)

    def engine(self, model="whisper-1", key="k", **kw) -> RemoteAsrEngine:
        return RemoteAsrEngine("m", "http://x/v1", model, lambda: key, transport=httpx.MockTransport(self), **kw)

    @property
    def formats(self) -> list[tuple]:
        return [(f["response_format"], len(f.get("timestamp_granularities[]", []))) for f in self.forms]


# ---------------------------------------------------------------- 文件任务并行测试替身


# 长度 1～5 秒，用长度辨认块；间隔 3 秒，超过 group_regions 的 2 秒合并阈值
PARALLEL_CHUNKS = [(0.0, 1.0), (4.0, 6.0), (9.0, 12.0), (15.0, 19.0), (22.0, 27.0)]


def chunk_result(n: int, language: str | None = "zh") -> EngineResult:
    return EngineResult(sentences=[TimedSentence(text=f"第{n}段。", start=0.0, end=float(n), words=[])], language=language)


class ControlledAsrEngine(AsrEngine):
    """由测试用事件控制每块何时返回；active / max_active 记录真实并发数。"""

    remote = True
    vram_mb = 0.0

    def __init__(self, respond=None) -> None:
        self.respond = respond
        self.active = 0
        self.max_active = 0
        self.starts: list[int] = []
        self.languages: dict[int, list[str | None]] = {}
        self._lock = threading.Lock()

    def transcribe(self, audio, *, language, prompt="", word_timestamps=False, fast=False, task="transcribe", should_stop=None):
        n = int(round(len(audio) / SAMPLE_RATE))
        with self._lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.starts.append(n)
            self.languages.setdefault(n, []).append(language)
        try:
            if self.respond is not None:
                return self.respond(n, audio, language, should_stop)
            return chunk_result(n, language or "zh")
        finally:
            with self._lock:
                self.active -= 1

    def active_now(self) -> int:
        with self._lock:
            return self.active


def make_file_task(tmp_path, engine, chunks, *, remote=True, language="zh"):
    """直接驱动 TaskManager._process：外部服务 / 本机模型都经过真实的 EngineManager 计数。"""
    store = ModelStore(tmp_path / "models", publish=lambda _info: None, engine_unavailable_reason=lambda _engine: None)
    if remote:
        model = store.add_remote("http://x/v1", "m", languages=["zh", "en", "ja"], live_partials=False)
        model_id = model.id
    else:
        model_id = "whisper-large-v3-turbo"
        home = store.home_for(model_id)
        home.mkdir(parents=True)
        (home / COMPLETE_MARKER).write_text("ok")
    engines = EngineManager(store, "cpu", loader=lambda _id: engine)
    duration = max(end for _start, end in chunks) + 0.5
    audio = np.zeros(int(duration * SAMPLE_RATE), dtype=np.float32)
    events = []
    tm = TaskManager(
        tmp_path / "tasks.json",
        engines,
        publish=events.append,
        decoder=lambda *_a, **_k: audio,
        vad=lambda _audio: chunks,
    )
    media = tmp_path / "a.wav"
    media.write_bytes(b"fake")
    task = tm.create(
        [NewTaskInput(file_path=str(media), file_name="a.wav", kind="audio")],
        TranscriptionOptions(model_id=model_id, language=language),
    )[0]
    return tm, engines, task, events, model_id


def start_file_task(tm, task):
    cancel = threading.Event()
    thread = threading.Thread(target=tm._process, args=(task, cancel), daemon=True)
    thread.start()
    return thread, cancel


def spy_submissions(monkeypatch) -> list[int]:
    """记录并行调度提交的块下标；串行路径不应出现任何提交。"""
    submissions = []
    real_submit = ThreadPoolExecutor.submit

    def submit(self, fn, /, *args, **kwargs):
        if args and isinstance(args[0], int):
            submissions.append(args[0])
        return real_submit(self, fn, *args, **kwargs)

    monkeypatch.setattr(ThreadPoolExecutor, "submit", submit)
    return submissions


@pytest.fixture(autouse=True)
def no_wait(monkeypatch):
    monkeypatch.setattr(openai_engine, "RETRY_DELAYS", (0.0, 0.0))


# ---------------------------------------------------------------- 地址


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (" http://127.0.0.1:8000/v1/ ", "http://127.0.0.1:8000/v1"),
        ("https://api.openai.com/v1/audio/transcriptions", "https://api.openai.com/v1"),
        ("http://nas:9000", "http://nas:9000"),
    ],
)
def test_normalize_base_url(text, expected):
    assert normalize_base_url(text) == expected


@pytest.mark.parametrize("text", ["", "127.0.0.1:8000/v1", "ftp://x/v1", "http://", "http://u:p@x/v1", "http://x/v1?a=1", "http://x:abc/v1"])
def test_invalid_base_url(text):
    with pytest.raises(CustomModelError, match="接口地址"):
        normalize_base_url(text)


def test_key_belongs_to_one_address():
    a, b = model_id("http://a/v1", "m"), model_id("http://b/v1", "m")
    assert a != b and a != model_id("http://a/v1", "n") and a == model_id("http://a/v1", "m")
    assert secret_name(a) == f"asr.{a}.apiKey"


def test_local_network_bypasses_proxy():
    local = ["http://127.0.0.1:1/v1", "http://localhost/v1", "http://[::1]:1/v1", "http://192.168.1.5/v1", "http://nas/v1", "http://pc.local/v1"]
    assert all(map(is_local_network, local))
    assert not is_local_network("https://api.openai.com/v1") and not is_local_network("http://8.8.8.8/v1")


# ---------------------------------------------------------------- 请求与返回格式


def test_word_timestamps():
    s = Service(lambda f: {"text": TEXT, "language": "chinese", "segments": SEGMENTS, "words": WORDS})
    r = s.engine().transcribe(AUDIO, language="zh", prompt=" 会议 ", word_timestamps=True)
    assert [(x.text, x.start, x.end) for x in r.sentences] == [("你好，世界。", 0.0, 1.0), ("今天开会。", 1.0, 2.0)]
    assert "".join(w.text for w in r.sentences[0].words) == "你好，世界。"
    assert r.language == "zh"
    request, fields = s.requests[0], s.forms[0]
    assert str(request.url) == "http://x/v1/audio/transcriptions" and request.headers["authorization"] == "Bearer k"
    assert (fields["model"], fields["language"], fields["prompt"]) == ("whisper-1", "zh", "会议")
    assert fields["timestamp_granularities[]"] == ["word", "segment"]
    assert b'filename="audio.wav"' in request.content and b"RIFF" in request.content


def test_segments_are_split_into_sentences_with_estimated_times():
    s = Service(lambda f: {"text": TEXT, "segments": SEGMENTS})
    r = s.engine().transcribe(AUDIO, language=None, word_timestamps=True)
    first, second = r.sentences
    assert (first.text, second.text) == ("你好，世界。", "今天开会。")
    assert first.start == 0 and first.end <= second.start < 2.0 and second.end == pytest.approx(4.0)
    assert first.words == [] and "language" not in s.forms[0]


def test_falls_back_to_plain_json_and_remembers():
    def respond(f):
        if f["response_format"] == "verbose_json":
            return httpx.Response(400, json={"error": {"message": "response_format 'verbose_json' is not compatible"}})
        return {"text": "Hello there. How are you?", "languages": [{"code": "en"}]}

    s = Service(respond)
    e = s.engine("gpt-transcribe")
    r = e.transcribe(AUDIO, language="en", word_timestamps=True)
    assert s.formats == [("verbose_json", 2), ("verbose_json", 0), ("json", 0)]
    assert [x.text for x in r.sentences] == ["Hello there.", "How are you?"] and r.language == "en"
    assert r.sentences[0].start == 0 and r.sentences[1].end == pytest.approx(4.0)
    # 新模型用 languages 数组，不能再发送 language
    assert s.forms[0]["languages[]"] == ["en"] and "language" not in s.forms[0]
    e.transcribe(AUDIO, language="en", word_timestamps=True)
    assert s.formats[3:] == [("json", 0)]


def test_server_error_does_not_disable_timestamps():
    replies = iter([httpx.Response(500), {"text": "a", "segments": []}, {"text": "b", "words": []}])
    s = Service(lambda f: next(replies))
    e = s.engine()
    e.transcribe(AUDIO, language=None, word_timestamps=True)
    e.transcribe(AUDIO, language=None, word_timestamps=True)
    assert s.formats == [("verbose_json", 2), ("verbose_json", 0), ("verbose_json", 2)]


def test_one_odd_rejection_does_not_disable_timestamps():
    """偶然一段被拒绝（400）不能让整个文件失去时间戳；成功过的格式、连续被拒绝的格式分别处理。"""
    ok, bad, plain = {"text": "a", "words": []}, httpx.Response(400, json={"error": "bad audio"}), {"text": "a"}
    replies = iter([bad, plain, ok, bad, plain, bad, plain, bad, plain, ok])
    s = Service(lambda f: next(replies))
    e = s.engine()
    for _ in range(6):
        e.transcribe(AUDIO, language=None, word_timestamps=True)
    assert [f for f in s.formats if f != ("verbose_json", 0)] == [("verbose_json", 2)] * 6
    # 从未成功过：连续几段都被拒绝后不再尝试
    s = Service(lambda f: plain if f["response_format"] == "json" else bad)
    e = s.engine()
    for _ in range(4):
        e.transcribe(AUDIO, language=None, word_timestamps=True)
    assert s.formats == [("verbose_json", 2), ("verbose_json", 0), ("json", 0)] * 3 + [("json", 0)]


def test_partial_results_use_one_simple_request():
    s = Service(lambda f: httpx.Response(503))
    with pytest.raises(RemoteAsrError):
        s.engine().transcribe(AUDIO, language=None, fast=True)
    assert s.formats == [("json", 0)]


def test_parse_result_tolerates_odd_responses():
    r = parse_result({"text": "<|zh|><|NEUTRAL|>你好。", "language": "Klingon"}, 2.0, word_timestamps=True)
    assert r.text == "你好。" and r.language is None
    assert parse_result({"text": "  ", "segments": None, "language": "zh-CN"}, 2.0, word_timestamps=True).sentences == []
    # whisper.cpp 在句段之间换行，可能断在句子中间；中日文接起来不加空格
    for raw, expected in ((" We will talk\n about it.\n", "We will talk about it."), ("今天\n 开会。\n", "今天开会。")):
        assert [x.text for x in parse_result({"text": raw}, 2.0, word_timestamps=False).sentences] == [expected]
    # whisper.cpp：词在句段里；时间超出音频范围、缺少时间的项
    nested = {"text": "Hi you", "segments": [{"text": "Hi you", "words": [{"word": " Hi", "start": -1, "end": 1}, {"word": " you", "start": 1, "end": 99}, {"word": "x"}]}]}
    s = parse_result(nested, 2.0, word_timestamps=True).sentences[0]
    assert (s.start, s.end, [w.text for w in s.words]) == (0.0, 2.0, ["Hi", " you"])


def test_results_can_always_be_sent_to_the_ui():
    """落单的代理字符无法编码为 UTF-8，NaN 不是合法 JSON：都不能传给界面或写进任务文件。"""
    nan = float("nan")
    raw = {
        "text": "好\ud83d的。",
        "words": [{"word": "好\ud83d", "start": 0, "end": 1, "probability": nan}, {"word": "的", "start": 1, "end": 10**400}],
        "segments": [{"text": "好的。", "start": 0, "end": nan}],
    }
    reply = httpx.Response(200, content=json.dumps(raw).encode())
    r = Service(lambda f: reply).engine().transcribe(AUDIO, language=None, word_timestamps=True)
    segments = [s.dump() for s in sentences_to_segments(r.sentences, 0.0)]
    json.dumps(segments, ensure_ascii=False, allow_nan=False).encode("utf-8")
    assert r.text == "好的。"
    reply = httpx.Response(400, content=json.dumps({"error": "坏\udc00了"}).encode())
    with pytest.raises(RemoteAsrError, match="坏了"):
        Service(lambda f: reply).engine().transcribe(AUDIO, language=None)


def test_garbled_word_tokens_fall_back_to_segment_times():
    """whisper.cpp 把一个汉字拆成几个乱码 token：不能用来对应文字，否则后面的字幕时间越来越偏。"""
    words = [{"word": "\ufffd", "start": i * 0.25, "end": i * 0.25 + 0.25} for i in range(8)]
    words += [{"word": c, "start": 2 + i * 0.5, "end": 2.5 + i * 0.5} for i, c in enumerate("今天开会")]
    data = {"text": "你好世界。今天开会。", "segments": [{"text": "你好世界。", "start": 0, "end": 2, "words": words[:8]}, {"text": "今天开会。", "start": 2, "end": 4, "words": words[8:]}]}
    r = parse_result(data, 4.0, word_timestamps=True)
    assert [(s.start, s.end, s.words) for s in r.sentences] == [(0.0, 2.0, []), (2.0, 4.0, [])]


# ---------------------------------------------------------------- 出错、重试与取消


@pytest.mark.parametrize(
    ("reply", "message"),
    [
        (httpx.Response(401, json={"error": {"message": "bad key"}}), "API Key 无效或没有权限（401）：bad key"),
        (httpx.Response(404, json={"detail": "no model"}), "找不到转写接口或模型.*no model"),
        (httpx.Response(307, headers={"location": "http://evil/"}), "要求跳转到 http://evil/"),
        (httpx.Response(200, text="<html>", headers={"content-type": "text/html"}), "检查接口地址"),
        (httpx.Response(200, json={"error": "failed to read"}), "返回错误：failed to read"),
        (httpx.ReadTimeout("t"), "没有响应"),
    ],
)
def test_errors_are_explained_and_not_retried(reply, message):
    s = Service(lambda f: reply)
    with pytest.raises(RemoteAsrError, match=message):
        s.engine().transcribe(AUDIO, language=None)
    assert len(s.requests) == 1


def test_temporary_failures_are_retried():
    replies = iter([httpx.ConnectError("refused"), httpx.Response(429, headers={"retry-after": "0"}), {"text": "好。"}])
    s = Service(lambda f: next(replies))
    assert s.engine().transcribe(AUDIO, language=None).text == "好。"
    s = Service(lambda f: httpx.ConnectError("refused"))
    with pytest.raises(RemoteAsrError, match="无法连接语音识别服务（http://x/v1）：refused"):
        s.engine().transcribe(AUDIO, language=None)
    assert len(s.requests) == 3


@pytest.mark.parametrize("status", [500, 503, 520, 524])
def test_server_hiccup_does_not_fail_the_whole_file(status):
    """长文件有上百段：最简单的格式偶尔返回一次 5xx 也要重试。"""
    replies = iter([httpx.Response(status)] * 2 + [{"text": "好。"}])
    e = Service(lambda f: next(replies)).engine()
    e._unsupported = {"words", "segments"}
    assert e.transcribe(AUDIO, language=None).text == "好。"


def test_long_retry_after_fails_immediately():
    s = Service(lambda f: httpx.Response(429, headers={"retry-after": "3600"}))
    with pytest.raises(RemoteAsrError, match="额度"):
        s.engine().transcribe(AUDIO, language=None)
    assert len(s.requests) == 1


def test_invalid_key_characters():
    with pytest.raises(RemoteAsrError, match="无效字符"):
        Service(lambda f: {"text": ""}).engine(key="密钥").transcribe(AUDIO, language=None)
    s = Service(lambda f: {"text": ""})
    s.engine(key=None).transcribe(AUDIO, language=None)
    assert "authorization" not in s.requests[0].headers


def test_cancel_does_not_wait_for_the_response():
    release = threading.Event()

    def respond(_f):
        release.wait(5)
        return {"text": "x"}

    started = time.perf_counter()
    with pytest.raises(InferenceCancelled):
        Service(respond).engine().transcribe(AUDIO, language=None, should_stop=lambda: True)
    assert time.perf_counter() - started < 2
    release.set()
    assert Service(lambda f: {"text": "x"}).engine().transcribe(AUDIO, language=None, should_stop=lambda: False).text == "x"
    with pytest.raises(RemoteAsrError):
        Service(lambda f: httpx.Response(401)).engine().transcribe(AUDIO, language=None, should_stop=lambda: False)


def test_check_and_prepare():
    assert Service(lambda f: {"text": "", "segments": []}).engine().check() is True
    assert Service(lambda f: {"text": ""}).engine().check() is False
    Service(lambda f: httpx.Response(400)).engine().prepare()  # 可能只是不接受静音
    with pytest.raises(RemoteAsrError):
        Service(lambda f: httpx.Response(401)).engine().prepare()
    Service(lambda f: httpx.Response(500)).engine().prepare()  # 有的服务遇到没有人声的音频会出错
    Service(lambda f: {"text": None}).engine().prepare()
    down = Service(lambda f: httpx.ConnectError("refused"))
    with pytest.raises(RemoteAsrError):
        down.engine().prepare()
    assert len(down.requests) == 1  # 用户在等，不重试


# ---------------------------------------------------------------- 文件任务并行


def test_remote_file_chunks_run_in_parallel_and_merge_in_order(tmp_path, monkeypatch):
    """前三块同时发出；第二块先完成也不能先出现在界面，第一块补齐后才按顺序合并。"""
    monkeypatch.setattr(tasks_mod, "PUBLISH_INTERVAL", -1)  # 每次合并都推送，便于检查顺序
    chunks = PARALLEL_CHUNKS[:4]
    started = {n: threading.Event() for n in range(1, 5)}
    release = {n: threading.Event() for n in range(1, 5)}

    def respond(n, _audio, language, _should_stop):
        started[n].set()
        release[n].wait(2)
        return chunk_result(n, language or "zh")

    engine = ControlledAsrEngine(respond)
    tm, _engines, task, events, _model_id = make_file_task(tmp_path, engine, chunks)
    two_ready = threading.Event()
    original_publish = tm._publish_raw

    def publish(event):
        original_publish(event)
        if len(event.get("task", {}).get("segments", [])) == 2:
            two_ready.set()

    tm._publish_raw = publish
    thread, _cancel = start_file_task(tm, task)
    try:
        for n in (1, 2, 3):
            assert started[n].wait(2)
        assert not started[4].is_set()  # 最多 3 块同时进行
        release[2].set()
        assert started[4].wait(2)  # 空出的位置立即补上下一块
        assert task.segments == []  # 第 2 块已完成，但第 1 块未完成时不能提前合并
        release[1].set()
        assert two_ready.wait(2)
        seen = [[s["text"] for s in e["task"].get("segments", [])] for e in events]
        seen = [texts for texts in seen if texts]
        assert seen[:2] == [["第1段。"], ["第1段。", "第2段。"]]
        release[3].set()
        release[4].set()
        thread.join(2)
        assert not thread.is_alive()
    finally:
        for event in release.values():
            event.set()
        thread.join(2)
    assert task.status == "done", task.error
    assert [s.text for s in task.segments] == [f"第{n}段。" for n in range(1, 5)]
    assert engine.max_active == tasks_mod.REMOTE_FILE_PARALLEL
    progresses = [e["task"]["progress"] for e in events if "progress" in e["task"]]
    assert all(a <= b for a, b in zip(progresses, progresses[1:]))


def test_remote_auto_language_is_detected_serially_before_parallel(tmp_path, monkeypatch):
    submissions = spy_submissions(monkeypatch)
    engine = ControlledAsrEngine()
    tm, _engines, task, _events, _model_id = make_file_task(tmp_path, engine, PARALLEL_CHUNKS[:4], language="auto")
    tm._process(task, threading.Event())
    assert task.status == "done", task.error
    assert task.detected_language == "zh"
    assert submissions == [1, 2, 3]  # 第 0 块没有进入并行池：先由它确定语言
    assert engine.languages[1] == [None]
    assert engine.languages[2] == ["zh"] and engine.languages[3] == ["zh"] and engine.languages[4] == ["zh"]


def test_remote_service_without_language_still_runs_in_parallel(tmp_path, monkeypatch):
    """gpt-4o-transcribe 等服务只返回文字、不返回语言：不能为了等语言而整份逐段识别。"""
    submissions = spy_submissions(monkeypatch)
    engine = ControlledAsrEngine(lambda n, _audio, _language, _stop: chunk_result(n, None))
    tm, _engines, task, _events, _model_id = make_file_task(tmp_path, engine, PARALLEL_CHUNKS[:4], language="auto")
    tm._process(task, threading.Event())
    assert task.status == "done", task.error
    assert submissions == [1, 2, 3]
    assert [s.text for s in task.segments] == [f"第{n}段。" for n in range(1, 5)]


def test_remote_file_rate_limit_falls_back_to_serial(tmp_path, monkeypatch):
    """429 已耗尽引擎自己的重试：等正在进行的请求结束，再从失败块开始逐段识别。"""
    submissions = spy_submissions(monkeypatch)
    chunks = PARALLEL_CHUNKS
    started = {n: threading.Event() for n in (1, 2)}
    release = {n: threading.Event() for n in (1, 2)}
    rate_failed = threading.Event()
    retry_started = threading.Event()
    retry_release = threading.Event()
    attempts: dict[int, int] = {}
    attempts_lock = threading.Lock()
    active_at_retry = []

    def respond(n, _audio, language, _should_stop):
        with attempts_lock:
            attempts[n] = attempts.get(n, 0) + 1
            attempt = attempts[n]
        if n in (1, 2) and attempt == 1:
            started[n].set()
            release[n].wait(2)
            return chunk_result(n, language or "zh")
        if n == 3:
            if attempt == 1:
                started[1].wait(2)
                started[2].wait(2)
                rate_failed.set()
                raise RemoteAsrError("请求过于频繁或额度已用完（429）", 429)
            active_at_retry.append(engine.active_now())
            retry_started.set()
            retry_release.wait(2)
            return chunk_result(n, language or "zh")
        return chunk_result(n, language or "zh")

    engine = ControlledAsrEngine(respond)
    tm, _engines, task, _events, _model_id = make_file_task(tmp_path, engine, chunks)
    thread, _cancel = start_file_task(tm, task)
    try:
        assert started[1].wait(2) and started[2].wait(2)
        assert rate_failed.wait(2)
        release[1].set()
        release[2].set()
        assert retry_started.wait(2)
        retry_release.set()
        thread.join(2)
        assert not thread.is_alive()
    finally:
        release[1].set()
        release[2].set()
        retry_release.set()
        thread.join(2)
    assert task.status == "done", task.error
    assert attempts[3] == 2  # 并行时的 429 之后又重试了一次
    assert active_at_retry == [1]  # 重试时其它进行中的请求已经结束
    assert submissions == [0, 1, 2]  # 429 后不再提交新的并行块
    assert [s.text for s in task.segments] == [f"第{n}段。" for n in range(1, 6)]


def test_remote_file_other_error_stops_inflight_and_releases_engine(tmp_path, monkeypatch):
    submissions = spy_submissions(monkeypatch)
    chunks = PARALLEL_CHUNKS[:4]
    started = {n: threading.Event() for n in (1, 2, 3)}
    release = {n: threading.Event() for n in (1, 3)}
    stopped = {n: threading.Event() for n in (1, 3)}

    def respond(n, _audio, language, should_stop):
        if n in (1, 3):
            started[n].set()
            while not (should_stop and should_stop()):
                if release[n].wait(0.01):
                    return chunk_result(n, language or "zh")
            stopped[n].set()
            raise InferenceCancelled
        if n == 2:
            started[n].set()
            started[1].wait(2)
            started[3].wait(2)
            raise RuntimeError("服务故障")
        return chunk_result(n, language or "zh")

    engine = ControlledAsrEngine(respond)
    tm, engines, task, _events, model_id = make_file_task(tmp_path, engine, chunks)
    thread, _cancel = start_file_task(tm, task)
    try:
        for n in (1, 2, 3):
            assert started[n].wait(2)
        thread.join(2)
        assert not thread.is_alive()  # 没有放行第 1、3 块：能返回说明它们被停止信号中止了
    finally:
        for event in release.values():
            event.set()
        thread.join(2)
    assert task.status == "failed" and task.error == "服务故障"
    assert stopped[1].is_set() and stopped[3].is_set()
    assert 4 not in engine.starts
    assert submissions == [0, 1, 2]
    assert engine.active_now() == 0
    assert engines._in_use[model_id] == 0


def test_remote_file_cancel_stops_without_leaking_engine_use(tmp_path):
    chunks = PARALLEL_CHUNKS[:4]
    started = {n: threading.Event() for n in (1, 2, 3)}
    release = {n: threading.Event() for n in (1, 2, 3)}
    stopped = {n: threading.Event() for n in (1, 2, 3)}

    def respond(n, _audio, language, should_stop):
        started[n].set()
        while not (should_stop and should_stop()):
            if release[n].wait(0.01):
                return chunk_result(n, language or "zh")
        stopped[n].set()
        raise InferenceCancelled

    engine = ControlledAsrEngine(respond)
    tm, engines, task, _events, model_id = make_file_task(tmp_path, engine, chunks)
    thread, cancel = start_file_task(tm, task)
    try:
        for n in (1, 2, 3):
            assert started[n].wait(2)
        cancel.set()
        thread.join(2)
        assert not thread.is_alive()  # 没有放行任何请求：能返回说明取消足够及时
    finally:
        cancel.set()
        for event in release.values():
            event.set()
        thread.join(2)
    assert task.status == "cancelled"
    assert all(stopped[n].is_set() for n in (1, 2, 3))
    assert 4 not in engine.starts
    assert engine.active_now() == 0
    assert engines._in_use[model_id] == 0


def test_local_model_file_chunks_stay_serial(tmp_path, monkeypatch):
    submissions = spy_submissions(monkeypatch)
    engine = ControlledAsrEngine()
    engine.remote = False
    tm, _engines, task, _events, _model_id = make_file_task(tmp_path, engine, PARALLEL_CHUNKS[:3], remote=False)
    tm._process(task, threading.Event())
    assert task.status == "done", task.error
    assert submissions == []
    assert engine.max_active == 1 and engine.starts == [1, 2, 3]


# ---------------------------------------------------------------- 实时转写


@pytest.mark.parametrize("partials", [True, False])
async def test_live_partials_can_be_turned_off(partials):
    engine = Service(lambda f: {"text": "你好。"}).engine(live_partials=partials)

    class Manager:
        resolve = staticmethod(lambda *_a: "m")
        get = staticmethod(lambda _id: engine)
        transcribe = staticmethod(lambda _id, audio, *, high_priority, **kw: engine.transcribe(audio, **kw))

    events = []

    async def send(msg):
        events.append(msg["type"])

    import asyncio

    session = LiveSession(LiveConfig(endpoint_ms=500, translation=LiveTranslation(enabled=False)), Manager(), send, vad=EnergyVad())
    assert await session.start()
    audio = np.concatenate([tone(2.0), silence(1.0)])
    for i in range(0, len(audio), 1600):
        await session.feed(to_pcm16(audio[i : i + 1600]))
        await asyncio.sleep(0.005)
    await session.stop()
    assert "final" in events and ("partial" in events) is partials


# ---------------------------------------------------------------- 登记与接口


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path / "data"))
    state = build_state(Settings(), vad_factory=EnergyVad, decoder=lambda path, **kw: AUDIO, vad=lambda a: [(0.0, 4.0)])
    media = tmp_path / "a.wav"
    media.write_bytes(b"x")
    with TestClient(create_app(state, extra_allowed_clients=frozenset({"testclient"}))) as client:
        yield client, state, media


def test_service_is_used_like_a_model(env, monkeypatch):
    client, state, media = env
    service = Service(lambda f: {"text": TEXT, "language": "zh", "segments": SEGMENTS, "words": WORDS})
    real = httpx.Client
    monkeypatch.setattr(openai_engine.httpx, "Client", lambda **kw: real(**{**kw, "transport": httpx.MockTransport(service)}))
    target = {"baseUrl": "http://x/v1/", "model": "whisper-1"}

    assert client.post("/v1/models/remote/test", json={**target, "apiKey": "typed"}).json() == {"timestamps": True}
    assert service.requests[-1].headers["authorization"] == "Bearer typed"
    assert client.post("/v1/models/remote", json={**target, "languages": []}).status_code == 422
    assert client.post("/v1/models/remote", json={**target, "model": " ", "languages": ["zh"]}).status_code == 400
    added = client.post("/v1/models/remote", json={**target, "name": "我的服务", "languages": ["zh"], "livePartials": False}).json()
    assert (added["engine"], added["status"], added["sizeMB"], added["vramMB"], added["imported"]) == ("openai-api", "installed", 0, 0, True)
    assert added["remote"] == {"baseUrl": "http://x/v1", "model": "whisper-1", "livePartials": False}

    # 已保存的 Key：测试与识别都会使用，但不会发给另一个地址
    client.put("/v1/secrets", json={"secrets": {secret_name(added["id"]): "saved"}})
    client.post("/v1/models/remote/test", json=target)
    assert service.requests[-1].headers["authorization"] == "Bearer saved"
    client.post("/v1/models/remote/test", json={**target, "baseUrl": "http://y/v1"})
    assert "authorization" not in service.requests[-1].headers

    body = {
        "inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}],
        "options": {"modelId": added["id"], "language": "auto", "task": "transcribe", "wordTimestamps": True, "vad": True, "prompt": ""},
    }
    task_id = client.post("/v1/tasks", json=body).json()[0]["id"]
    for _ in range(100):
        task = next(t for t in client.get("/v1/tasks").json() if t["id"] == task_id)
        if task["status"] in ("done", "failed"):
            break
        time.sleep(0.05)
    assert task["status"] == "done" and [s["text"] for s in task["segments"]] == ["你好，世界。", "今天开会。"]
    assert task["detectedLanguage"] == "zh" and service.requests[-1].headers["authorization"] == "Bearer saved"

    # 不参与自动选择；重复添加即更新
    with pytest.raises(NoModelError, match="自动选择"):
        state.engines.resolve("auto", "zh")
    again = client.post("/v1/models/remote", json={**target, "languages": ["zh", "ja"]}).json()
    assert (again["id"], again["name"], again["languages"]) == (added["id"], "whisper-1", ["zh", "ja"])
    assert client.delete(f"/v1/models/{added['id']}").status_code == 204
    assert added["id"] not in [m["id"] for m in client.get("/v1/models").json()]


def test_service_errors_reach_the_dialog(env, monkeypatch):
    client, *_ = env
    service = Service(lambda f: httpx.Response(401, json={"error": {"message": "nope"}}))
    real = httpx.Client
    monkeypatch.setattr(openai_engine.httpx, "Client", lambda **kw: real(**{**kw, "transport": httpx.MockTransport(service)}))
    res = client.post("/v1/models/remote/test", json={"baseUrl": "http://x/v1", "model": "m"})
    assert res.status_code == 400 and "API Key" in res.json()["detail"]
    res = client.post("/v1/models/remote/test", json={"baseUrl": "x", "model": "m"})
    assert res.status_code == 400 and "http://" in res.json()["detail"]


def test_remote_service_does_not_wait_for_gpu_or_evict_models(env):
    _client, state, _media = env
    info = state.store.add_remote("http://x/v1", "m", languages=["zh"], live_partials=True)
    remote = Service(lambda f: {"text": "好。"}).engine()
    local = FakeEngine("local")
    m = EngineManager(state.store, "cpu", 1, loader=lambda i: remote if i == info.id else local)
    m.get("local")
    m.gpu.acquire(True)  # 本机模型正在识别
    assert m.transcribe(info.id, AUDIO, high_priority=False, language=None).text == "好。"
    assert m.loaded_ids() == ["local"] and not local.unloaded
