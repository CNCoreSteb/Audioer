"""事件总线：把任务进度、模型下载状态推送给所有 /v1/events WebSocket 客户端。

publish 可以在任意线程调用（推理线程里报告进度），内部转回事件循环线程分发。
"""

from __future__ import annotations

import asyncio
from typing import AsyncIterator


class EventHub:
    def __init__(self) -> None:
        self._clients: set[asyncio.Queue[dict]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def publish(self, event: dict) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            self._fanout(event)
        else:
            loop.call_soon_threadsafe(self._fanout, event)

    def _fanout(self, event: dict) -> None:
        for q in list(self._clients):
            # 慢客户端：丢掉最旧的事件，保证总线不被阻塞（状态类事件后发的会覆盖先发的）
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            q.put_nowait(event)

    async def subscribe(self) -> AsyncIterator[dict]:
        q: asyncio.Queue[dict] = asyncio.Queue(maxsize=500)
        self._clients.add(q)
        try:
            while True:
                yield await q.get()
        finally:
            self._clients.discard(q)

    @property
    def client_count(self) -> int:
        return len(self._clients)
