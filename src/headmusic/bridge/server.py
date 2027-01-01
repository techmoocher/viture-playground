"""The WebSocket server: one page, on this computer only. It can say hello, ping and ack; nothing can reach the glasses.

Flow control. Socket buffers hold minutes of samples, so a full socket would never tell us that the page is stuck. The page
therefore acknowledges samples, and at most `limit` may be unacknowledged. The rest waits in the SampleQueue, which drops the
oldest. A page that was blocked for long gets at most two limits of samples, not everything it missed.
"""
from __future__ import annotations

import asyncio
import hmac
import secrets
import threading
import time
from typing import Callable, Optional
from urllib.parse import urlsplit

from headmusic.bridge import protocol as P
from headmusic.bridge.queue import SampleQueue
from headmusic.bridge.stamper import StampedSample, Stamper, StreamEnd, StreamStart

HOST = "127.0.0.1"  # not configurable: the stream must not leave this computer
DEFAULT_PORT = 8765
DEFAULT_ORIGINS = ("http://localhost:5173",)
BACKLOG_S = 0.25
HELLO_TIMEOUT_S = 5.0
STATUS_INTERVAL_S = 1.0
CLOSE_REFUSED, CLOSE_PROTOCOL = 4001, 4002


def check_origin(origin: str) -> str:
    """Only pages served from this computer may be allowed."""
    u = urlsplit(origin)
    if u.scheme not in ("http", "https") or u.hostname not in ("localhost", "127.0.0.1") or "@" in origin or origin != f"{u.scheme}://{u.netloc}":
        raise ValueError(f"not a localhost origin: {origin}")
    return origin


class BridgeServer:
    """`sink` takes the items of any acquisition source, from any one thread, and never blocks."""

    def __init__(self, stamper: Stamper, source_kind: str, *, port: int = DEFAULT_PORT, origins: tuple[str, ...] = DEFAULT_ORIGINS,
                 diagnostics: bool = False, limit: Optional[int] = None, on_page: Callable[[], None] = lambda: None,
                 clock: Callable[[], int] = time.perf_counter_ns) -> None:
        self.stamper = stamper
        self.source_kind = source_kind
        self.port = port
        self.origins = tuple(check_origin(o) for o in origins)
        self.diagnostics = diagnostics
        self.on_page = on_page
        self.clock = clock
        self.token = secrets.token_hex(8)
        self.limit = limit or max(1, round(BACKLOG_S * float(stamper.cfg["imu"]["frequency_requested_hz"])))
        self.queue = SampleQueue(self.limit, self._wake)
        self.clients_refused = 0
        self._state_lock = threading.Lock()
        self._current: Optional[StreamStart] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._ready: Optional[asyncio.Event] = None
        self._busy = False

    # ------------------------------------------------------------------ acquisition thread
    def sink(self, item: object) -> None:
        out = self.stamper.feed(item)
        if out is None:
            return
        with self._state_lock:  # a client that connects now gets either this start or the one in the queue, never both
            if isinstance(out, StreamStart):
                self._current = out
            elif isinstance(out, StreamEnd):
                if self._current is None:
                    return
                self._current = None
            self.queue.put(out)

    def _wake(self) -> None:
        loop, ready = self._loop, self._ready
        if loop is not None and ready is not None:
            try:
                loop.call_soon_threadsafe(ready.set)
            except RuntimeError:
                pass  # the loop has just closed

    # ------------------------------------------------------------------ event loop
    async def serve(self, stop: asyncio.Event, started: Callable[[int], None] = lambda port: None) -> None:
        from websockets.asyncio.server import serve  # optional dependency: pip install -e .[bridge]
        self._loop, self._ready = asyncio.get_running_loop(), asyncio.Event()
        # No compression: it adds delay. No library keep-alive: the page's pings and the data age already tell.
        async with serve(self._client, HOST, self.port, origins=list(self.origins), process_request=self._check_host,
                         compression=None, ping_interval=None, max_size=P.MAX_MESSAGE_BYTES, close_timeout=1) as server:
            self.port = server.sockets[0].getsockname()[1]
            started(self.port)
            await stop.wait()

    def _check_host(self, connection, request):
        """A foreign name that resolves to 127.0.0.1 (DNS rebinding) still arrives with its own Host header."""
        if request.headers.get("Host") not in (f"{HOST}:{self.port}", f"localhost:{self.port}"):
            return connection.respond(403, "wrong host\n")
        return None

    async def _client(self, ws) -> None:
        from websockets.exceptions import ConnectionClosed
        try:
            hello = P.parse(await asyncio.wait_for(ws.recv(), HELLO_TIMEOUT_S))
            if hello["type"] != "hello":
                raise P.ProtocolError("hello expected")
            refusal = ("unsupported version" if hello["version"] != P.VERSION
                       else "wrong token" if not hmac.compare_digest(hello["token"].encode(), self.token.encode())
                       else "another page is connected" if self._busy else None)
            if refusal:
                self.clients_refused += 1
                await ws.close(CLOSE_REFUSED, refusal)
                return
            self._busy = True
            try:
                await self._stream(ws)
            finally:
                self._busy = False
                self.queue.close()
        except (P.ProtocolError, asyncio.TimeoutError) as e:
            await ws.close(CLOSE_PROTOCOL, str(e) or "no hello")
        except ConnectionClosed:
            pass

    async def _stream(self, ws) -> None:
        assert self._ready is not None
        await ws.send(P.welcome(self.source_kind, self.diagnostics))
        with self._state_lock:
            self.queue.open(self._current)
        self.on_page()
        credit = self.limit
        self._ready.set()

        async def receive() -> None:
            nonlocal credit
            async for text in ws:
                m = P.parse(text)
                if m["type"] == "ping":
                    await ws.send(P.pong(m["t0"], self.clock()))
                elif m["type"] == "ack":
                    credit += m["n"]
                    if credit > self.limit:
                        raise P.ProtocolError("more samples acknowledged than sent")
                    self._ready.set()
                else:
                    raise P.ProtocolError("unexpected hello")

        async def send() -> None:
            nonlocal credit
            while True:
                await self._ready.wait()
                self._ready.clear()
                batch: list[StampedSample] = []
                messages: list[str] = []

                def flush() -> None:
                    if batch:
                        messages.append(P.samples(batch, self.clock(), self.diagnostics))
                        batch.clear()

                for item in self.queue.take(credit):
                    if isinstance(item, StampedSample):
                        credit -= 1
                        batch.append(item)
                        continue
                    flush()
                    messages.append(P.stream_start(item) if isinstance(item, StreamStart) else P.stream_end(item))
                flush()
                for m in messages:
                    await ws.send(m)

        async def report() -> None:
            while True:
                await asyncio.sleep(STATUS_INTERVAL_S)
                d = None
                if self.diagnostics:
                    d = {**self.stamper.counts, "max_lateness_ms": self.stamper.max_lateness_ns / 1e6,
                         "queue_high_water": self.queue.high_water}
                await ws.send(P.status(self.queue.dropped, len(self.queue), d))

        tasks = [asyncio.create_task(f()) for f in (receive, send, report)]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                t.result()
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
