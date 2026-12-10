"""真实模型端到端验证（需要后端已启动且模型已下载）。

用法：
    uv run python scripts/e2e_real.py <媒体目录> [--translator-url URL --translator-model NAME] [--speed 1.0]

媒体目录中需要 zh_*.wav 与 en_*.wav 两类 16 kHz 单声道 WAV（可用 Windows TTS 生成）。
1. 文件转写：中文走自动选模型，英文指定英语，打印结果与速度
2. 实时转写：按 --speed 倍速推流中文音频，打印 partial / final / translation 与延迟
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
import wave
from pathlib import Path

import httpx
import websockets

BASE = "http://127.0.0.1:8765"


def read_wav(path: Path) -> bytes:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2, "需要 16k 单声道 16bit"
        return w.readframes(w.getnframes())


def file_tasks(media: Path) -> None:
    zh = next(media.glob("zh_*.wav"))
    en = next(media.glob("en_*.wav"))
    with httpx.Client(base_url=BASE, timeout=30) as c:
        created = []
        for path, lang in ((zh, "auto"), (en, "en")):
            body = {
                "inputs": [{"filePath": str(path), "fileName": path.name, "kind": "audio"}],
                "options": {"modelId": "auto", "language": lang, "wordTimestamps": True, "vad": True},
            }
            created += c.post("/v1/tasks", json=body).json()
        ids = {t["id"] for t in created}
        t0 = time.time()
        while True:
            tasks = {t["id"]: t for t in c.get("/v1/tasks").json() if t["id"] in ids}
            if all(t["status"] in ("done", "failed", "cancelled") for t in tasks.values()):
                break
            if time.time() - t0 > 600:
                sys.exit("文件任务超时")
            time.sleep(1)
        for t in tasks.values():
            print(f"\n== {t['fileName']}  状态={t['status']}  模型={t.get('resolvedModelId')}  "
                  f"语言={t.get('detectedLanguage')}  时长={t['media'].get('duration', 0):.1f}s  速度={t.get('speed') or 0:.1f}x")
            if t.get("error"):
                print("   错误：", t["error"])
            for s in t["segments"]:
                words = s.get("words") or []
                ok = "".join(w["text"] for w in words) == s["text"] if words else None
                print(f"   [{s['start']:6.2f} → {s['end']:6.2f}] {s['text']}   (词数 {len(words)}, 拼接一致={ok})")


async def realtime(media: Path, speed: float, translator_url: str | None, translator_model: str | None) -> None:
    pcm = read_wav(next(media.glob("zh_*.wav")))
    config = {
        "language": "auto",
        "modelId": "auto",
        "endpointMs": 600,
        "translation": {"enabled": bool(translator_url), "target": "en", "engine": "local"},
    }
    if translator_url:
        config["translator"] = {"engine": "local", "provider": "openai-compatible", "baseUrl": translator_url, "model": translator_model}

    print("\n== 实时转写（中文，译为英文）")
    async with websockets.connect(BASE.replace("http", "ws") + "/v1/realtime", max_size=None) as ws:
        t_start = time.perf_counter()
        await ws.send(json.dumps({"type": "start", "config": config}))
        first = json.loads(await ws.recv())
        print(f"   {first['type']}（模型加载 {time.perf_counter() - t_start:.1f}s）")
        if first["type"] != "ready":
            print("  ", first)
            return

        stats = {"partial": 0}
        finals: dict[str, str] = {}
        t0 = time.perf_counter()

        async def reader() -> None:
            async for raw in ws:
                e = json.loads(raw)
                elapsed = time.perf_counter() - t0
                if e["type"] == "partial":
                    stats["partial"] += 1
                    print(f"   {elapsed:5.1f}s partial  {e['text']}")
                elif e["type"] == "final":
                    s = e["segment"]
                    finals[s["id"]] = s["text"]
                    print(f"   {elapsed:5.1f}s FINAL    [{s['start']:.1f}-{s['end']:.1f}] ({s.get('language')}) {s['text']}")
                elif e["type"] == "translation":
                    print(f"   {elapsed:5.1f}s 译文     {e['text']}")
                elif e["type"] == "stats":
                    print(f"   {elapsed:5.1f}s 定稿延迟 {e['latencyMs']} ms")
                elif e["type"] in ("error", "ended"):
                    print(f"   {elapsed:5.1f}s {e['type']} {e.get('message', '')}")
                    if e["type"] == "ended":
                        return

        task = asyncio.create_task(reader())
        frame = 3200  # 100 ms
        for i in range(0, len(pcm), frame):
            await ws.send(pcm[i : i + frame])
            await asyncio.sleep(0.1 / speed)
        await ws.send(json.dumps({"type": "stop"}))
        await asyncio.wait_for(task, 60)
        print(f"   共 {stats['partial']} 次中间结果，{len(finals)} 句定稿")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("media", type=Path)
    p.add_argument("--translator-url")
    p.add_argument("--translator-model")
    p.add_argument("--speed", type=float, default=1.0, help="推流倍速，1.0 为实时")
    p.add_argument("--skip-files", action="store_true")
    a = p.parse_args()
    if not a.skip_files:
        file_tasks(a.media)
    asyncio.run(realtime(a.media, a.speed, a.translator_url, a.translator_model))


if __name__ == "__main__":
    main()
