"""外部语音识别服务（OpenAI 兼容接口）。识别在对方服务器上进行，不占用本机 GPU。

各家服务支持的返回格式不同，按“词级时间戳 → 句级时间戳 → 只有文字”依次尝试，并记住不支持的格式：
    whisper-1、faster-whisper 类服务     verbose_json，带句级 / 词级时间戳
    gpt-transcribe、多数其他架构的服务   只有 json，时间戳按字数在这一段语音内估算
"""

from __future__ import annotations

import io
import logging
import math
import re
import threading
import wave
from collections import Counter
from typing import Callable

import httpx
import numpy as np

from ..audio import SAMPLE_RATE
from ..chunking import TimedToken, align_sentences, join_sentences, split_sentences
from ..models.remote import is_local_network
from .base import QWEN_NAME_TO_CODE, AsrEngine, EngineResult
from .manager import LOCK_POLL, InferenceCancelled

log = logging.getLogger(__name__)

CONNECT_TIMEOUT = 10.0
# 本机服务第一次请求时可能要先加载模型，等久一些；中间结果过时就没有意义，尽快放弃
READ_TIMEOUT = 120.0
FAST_TIMEOUT = 20.0
# 连接中断、限流、服务暂时不可用时的重试间隔（秒）：长文件有上百段，不能因为一次波动整个失败
RETRY_DELAYS = (1.0, 4.0)
MAX_RETRY_AFTER = 30.0

_FORMATS: dict[str, dict] = {
    "words": {"response_format": "verbose_json", "timestamp_granularities[]": ["word", "segment"]},
    "segments": {"response_format": "verbose_json"},
    "json": {"response_format": "json"},
}
# 服务不认识所请求的返回格式时的状态码；500 也可能是，但不能据此断定，只在这一次改用更简单的格式
_UNSUPPORTED = (400, 415, 422, 501)
# 这些状态码也可能只是这一段音频的偶然问题。错误说明提到了返回格式，或连续这么多段都被拒绝，才认定不支持
_REJECT_LIMIT = 3
_ABOUT_FORMAT = re.compile(r"response_format|verbose_json|timestamp", re.IGNORECASE)
# SenseVoice 等模型的原始输出带有 <|zh|><|NEUTRAL|> 这样的标记，有的服务没有去掉
_TAGS = re.compile(r"<\|[^|<>]*\|>")
_SURROGATES = re.compile("[\ud800-\udfff]")
_CJK = "぀-ヿ㐀-䶿一-鿿豈-﫿"
_UNITS = re.compile(rf"[{_CJK}]|[^\W{_CJK}]+")  # 中日文单字或西文单词，不含标点（标点不占发音时间）


class RemoteAsrError(RuntimeError):
    """外部服务出错（中文原因，直接显示给用户）。status 为 HTTP 状态码，没有收到响应时为 None。"""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


def encode_wav(audio: np.ndarray) -> bytes:
    """编码为 16 位单声道 WAV：所有服务都支持，且不损失音质（28 秒约 0.9 MB）。"""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes((np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


def _temporary(status: int, last: bool) -> bool:
    """是否为暂时故障（限流、网关或服务一时不可用），值得重试。last 表示没有更简单的格式可换，500 也重试。"""
    return status in (408, 429) or status >= 502 or (status == 500 and last)


def _clean(value):
    """去掉文字中落单的代理字符：有的服务把一个表情符号截成两半返回，这样的文字无法保存，也无法发给界面。"""
    if isinstance(value, str):
        return _SURROGATES.sub("", value)
    if isinstance(value, list):
        return [_clean(v) for v in value]
    if isinstance(value, dict):
        return {_clean(k): _clean(v) for k, v in value.items()}
    return value


def _error_detail(resp: httpx.Response) -> str:
    """响应中的错误说明。OpenAI 为 {error: {message}}，FastAPI 类服务为 {detail}；网页等内容没有参考价值。"""
    try:
        data = _clean(resp.json())
    except ValueError:
        return "" if "html" in resp.headers.get("content-type", "") else resp.text.strip()[:200]
    if isinstance(data, dict):
        err = data.get("error") or data.get("detail") or data.get("message")
        data = err.get("message", err) if isinstance(err, dict) else err
    return str(data)[:200] if data else ""


def _http_error(resp: httpx.Response) -> RemoteAsrError:
    code = resp.status_code
    if 300 <= code < 400:
        # 不跟随跳转：请求带有录音与 API Key，不能发给用户没有填写的地址
        return RemoteAsrError(f"服务要求跳转到 {resp.headers.get('location', '其他地址')}，请直接填写最终的接口地址", code)
    if code in (401, 403):
        reason = "API Key 无效或没有权限"
    elif code == 404:
        reason = "找不到转写接口或模型，请检查接口地址（通常以 /v1 结尾）与模型名"
    elif code == 413:
        reason = "服务拒绝了这段音频（太大）"
    elif code == 429:
        reason = "请求过于频繁或额度已用完"
    else:
        reason = "语音识别服务返回错误"
    detail = _error_detail(resp)
    return RemoteAsrError(f"{reason}（{code}）" + (f"：{detail}" if detail else ""), code)


def _language(data: dict) -> str | None:
    """识别出的语言代码。各家写法不一：english / en / zh-CN，gpt-transcribe 为 languages: [{code}]。"""
    value = data.get("language")
    if not value and isinstance(data.get("languages"), list) and data["languages"]:
        first = data["languages"][0]
        value = first.get("code") if isinstance(first, dict) else first
    if not isinstance(value, str):
        return None
    value = value.strip().lower()
    code = QWEN_NAME_TO_CODE.get(value) or value.replace("_", "-").split("-")[0]
    return code if re.fullmatch(r"[a-z]{2,3}", code) else None  # 不认识的全名不能当作代码再传回去


def _number(value: object) -> float | None:
    """有限的数值，其余（缺少、文字、NaN、无穷大）为 None：NaN 不是合法的 JSON，界面会无法解析整条消息。"""
    try:
        return float(value) if isinstance(value, (int, float)) and math.isfinite(value) else None
    except OverflowError:
        return None


def _tokens(items: object, key: str, duration: float) -> list[TimedToken]:
    """取出带时间的词 / 句，跳过格式不对的项，时间限制在这段音频之内。"""
    out = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        text, start, end = item.get(key) or item.get("text"), _number(item.get("start")), _number(item.get("end"))
        if not isinstance(text, str) or start is None or end is None:
            continue
        start = min(max(0.0, start), duration)
        out.append(TimedToken(_TAGS.sub("", text), start, min(max(start, end), duration), _number(item.get("probability"))))
    return out


def _spread(text: str, start: float, end: float) -> list[TimedToken]:
    """没有更细的时间戳：把一段文字按字数平均分布到它的时间范围内（中日文按字，西文按单词）。"""
    units = _UNITS.findall(text)
    step = (end - start) / (sum(map(len, units)) or 1)
    out, pos = [], start
    for unit in units:
        out.append(TimedToken(unit, pos, pos + step * len(unit)))
        pos += step * len(unit)
    return out


def parse_result(data: dict, duration: float, *, word_timestamps: bool) -> EngineResult:
    # whisper.cpp 在各句段之间换行，常常断在句子中间：重新接起来
    lines = _TAGS.sub("", str(data["text"])).splitlines()
    text = join_sentences([line.strip() for line in lines if line.strip()])
    segments = _tokens(data.get("segments"), "text", duration)
    words = _tokens(data.get("words"), "word", duration)
    if not words and isinstance(data.get("segments"), list):  # whisper.cpp 等把词放在各个句段里
        words = [w for s in data["segments"] if isinstance(s, dict) for w in _tokens(s.get("words"), "word", duration)]
    if any("\ufffd" in w.text for w in words):
        # whisper.cpp 的“词”是解码单元，一个汉字可能拆成几个，各自都是乱码：对不上文字，时间会越来越偏，改用句段的时间
        words = []
    exact = bool(words)
    # 句段常在句子中间断开，所以不直接用作字幕：按标点断句后再对应到时间
    tokens = words or [t for s in segments for t in _spread(s.text, s.start, s.end)] or _spread(text, 0.0, duration)
    sentences = align_sentences(split_sentences(text), tokens, fallback_start=0.0, fallback_end=duration)
    if not (exact and word_timestamps):
        for s in sentences:
            s.words = []  # 估算出来的时间不足以逐字高亮
    return EngineResult(sentences=sentences, language=_language(data))


class RemoteAsrEngine(AsrEngine):
    remote = True
    vram_mb = 0.0

    def __init__(
        self,
        model_id: str,
        base_url: str,
        model: str,
        api_key: Callable[[], str | None] = lambda: None,
        *,
        live_partials: bool = True,
        transport: httpx.BaseTransport | None = None,  # 测试注入
    ) -> None:
        self.model_id = model_id
        self.base_url = base_url
        self.model = model
        self.live_partials = live_partials
        self._api_key = api_key  # 每次请求时读取：在界面上更换 Key 后立即生效
        self._unsupported: set[str] = set()
        self._works: set[str] = set()  # 成功过的格式：之后被拒绝只是个别情况
        self._rejections: Counter[str] = Counter()
        self._client = httpx.Client(
            transport=transport, trust_env=not is_local_network(base_url), headers={"User-Agent": "audioer-backend"}
        )

    # ------------------------------------------------------------ 请求

    def _post(self, wav: bytes, fields: dict, *, last: bool, fast: bool, retry: bool, stopped: threading.Event) -> dict:
        """发送一次请求（retry 时含重试），返回解析后的 JSON。last 见 _temporary。"""
        key = (self._api_key() or "").strip()
        read = FAST_TIMEOUT if fast else READ_TIMEOUT
        delays = iter(RETRY_DELAYS if retry else ())
        while True:
            wait = None
            try:
                resp = self._client.post(
                    f"{self.base_url}/audio/transcriptions",
                    data=fields,
                    files={"file": ("audio.wav", wav, "audio/wav")},
                    headers={"Authorization": f"Bearer {key}"} if key else None,
                    timeout=httpx.Timeout(read, connect=CONNECT_TIMEOUT),
                )
            except UnicodeEncodeError as exc:
                raise RemoteAsrError("API Key 含有无效字符（如全角字符或中文），请重新填写") from exc
            except httpx.InvalidURL as exc:
                raise RemoteAsrError(f"语音识别服务地址无效（{self.base_url}）：{exc}") from exc
            except httpx.ReadTimeout as exc:  # 已经等了很久，不再重试
                raise RemoteAsrError(f"语音识别服务超过 {read:.0f} 秒没有响应（{self.base_url}）") from exc
            except httpx.HTTPError as exc:
                error = RemoteAsrError(f"无法连接语音识别服务（{self.base_url}）：{exc or type(exc).__name__}")
            else:
                if resp.status_code < 300:
                    return self._json(resp)
                error = _http_error(resp)
                if not _temporary(resp.status_code, last):
                    raise error
                after = resp.headers.get("retry-after", "")
                wait = float(after) if after.isdigit() else None
            delay = next(delays, None)
            if delay is None or (wait or 0) > MAX_RETRY_AFTER:
                raise error
            log.warning("%s，稍后重试", error)
            if stopped.wait(max(delay, wait or 0)):
                raise InferenceCancelled

    @staticmethod
    def _json(resp: httpx.Response) -> dict:
        try:
            data = _clean(resp.json())
        except ValueError:
            data = None
        if isinstance(data, dict) and isinstance(data.get("text"), str):
            return data
        detail = _error_detail(resp) if isinstance(data, dict) else ""  # 有的服务出错时也返回 200
        if isinstance(data, dict) and "text" in data and data["text"] is None and not detail:
            return data | {"text": ""}  # 有的服务对没有人声的音频返回 null
        raise RemoteAsrError(
            f"语音识别服务返回错误：{detail}" if detail else "无法识别服务返回的内容，请检查接口地址（通常以 /v1 结尾）",
            resp.status_code,
        )

    def _request(
        self,
        audio: np.ndarray,
        *,
        language: str | None = None,
        prompt: str = "",
        words: bool = False,
        fast: bool = False,
        retry: bool = False,
        stopped: threading.Event,
    ) -> tuple[str, dict]:
        """返回（采用的格式, 响应）。服务不支持带时间戳的格式时依次改用更简单的格式。"""
        fields: dict = {"model": self.model}
        if language:
            # gpt-transcribe 改用 languages 数组，不再接受 language
            fields |= {"languages[]": [language]} if self.model.startswith("gpt-transcribe") else {"language": language}
        if prompt.strip():
            fields["prompt"] = prompt.strip()
        wav = encode_wav(audio)
        wanted = ["json"] if fast else [*(["words"] if words else []), "segments", "json"]
        formats = [f for f in wanted if f not in self._unsupported]
        rejected: list[tuple[str, str]] = []  # （格式, 错误说明）
        for fmt in formats:
            last = fmt == "json"
            try:
                data = self._post(wav, fields | _FORMATS[fmt], last=last, fast=fast, retry=retry, stopped=stopped)
            except RemoteAsrError as exc:
                if last or exc.status not in (*_UNSUPPORTED, 500):
                    raise
                if exc.status != 500:
                    rejected.append((fmt, str(exc)))
                continue
            self._works.add(fmt)
            self._rejections.pop(fmt, None)
            self._note_rejected(rejected, fmt)
            return fmt, data
        raise AssertionError("json 格式总会被尝试")

    def _note_rejected(self, rejected: list[tuple[str, str]], used: str) -> None:
        """换成更简单的格式后成功：确认是格式不受支持的，之后不再尝试（否则每一段都要多发一两次请求）。"""
        for fmt, message in rejected:
            if fmt in self._works:
                continue
            self._rejections[fmt] += 1
            if _ABOUT_FORMAT.search(message) or self._rejections[fmt] >= _REJECT_LIMIT:
                log.info("服务 %s 不支持返回格式 %s，改用 %s", self.base_url, fmt, used)
                self._unsupported.add(fmt)

    # ------------------------------------------------------------ 识别

    def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str | None,
        prompt: str = "",
        word_timestamps: bool = False,
        fast: bool = False,
        task: str = "transcribe",
        should_stop: Callable[[], bool] | None = None,
    ) -> EngineResult:
        """should_stop：文件任务的取消检查。请求可能要等很久，取消时立即放弃等待（请求留在后台线程中自行结束）。"""
        duration = len(audio) / SAMPLE_RATE
        stopped = threading.Event()

        def work() -> EngineResult:
            _fmt, data = self._request(
                audio, language=language, prompt=prompt, words=word_timestamps, fast=fast, retry=not fast, stopped=stopped
            )
            return parse_result(data, duration, word_timestamps=word_timestamps)

        if should_stop is None:
            return work()
        box: dict = {}

        def run() -> None:
            try:
                box["result"] = work()
            except BaseException as exc:  # noqa: BLE001 - 交给等待的线程抛出
                box["error"] = exc

        thread = threading.Thread(target=run, name="remote-asr", daemon=True)
        thread.start()
        while thread.is_alive():
            thread.join(LOCK_POLL)
            if thread.is_alive() and should_stop():
                stopped.set()
                raise InferenceCancelled
        if "error" in box:
            raise box["error"]
        return box["result"]

    def check(self) -> bool:
        """发送 1 秒静音，确认地址、模型名与 API Key 可用。返回服务是否提供时间戳；不可用时抛出 RemoteAsrError。

        用户在等结果，所以出错时不重试。
        """
        fmt, data = self._request(np.zeros(SAMPLE_RATE, dtype=np.float32), words=True, stopped=threading.Event())
        return fmt != "json" and ("segments" in data or "words" in data)

    def prepare(self) -> None:
        """实时转写开始前先连接一次：服务不可用时立即提示，而不是等说完第一句；也让本机服务提前加载模型。"""
        try:
            self.check()
        except RemoteAsrError as exc:
            if exc.status not in (*_UNSUPPORTED, 500):
                raise
            log.warning("服务 %s 拒绝了测试用的静音：%s", self.base_url, exc)  # 可能只是不接受静音，不妨碍使用

    def unload(self) -> None:
        """不主动关闭连接：可能还有请求在进行（如修改了服务信息）。连接随对象一起回收。"""
