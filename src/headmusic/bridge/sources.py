"""Sources that need no glasses, played in real time: a recorded session, or synthetic motion.

Both imitate the live source: items arrive in bursts, because the acquisition thread empties the ring buffer every few ms, and
host times are on this process's clock. The live source is the G0 one, headmusic.acquisition.viture_source; the CLI connects it.
"""
from __future__ import annotations

import math
import struct
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Callable, Iterable, Iterator, Optional

from headmusic.acquisition.replay_source import ReplaySource
from headmusic.acquisition.synthetic import DEVICE_T0, f32, generate
from headmusic.orientation.euler import quat_from_zyx
from headmusic.types import Event, RawPoseSample

START_DELAY_S = 0.05


class PacedSource:
    """Emits items when they are due. Item host times only set the pace; they are moved to `clock`'s timeline."""

    def __init__(self, items: Iterable[object], sink: Callable[[object], None], drain_s: float,
                 clock: Callable[[], int] = time.perf_counter_ns) -> None:
        self._items, self._sink, self._drain_s, self._clock = items, sink, drain_s, clock
        self._stop = threading.Event()
        self.finished = threading.Event()
        self.emitted = 0
        self.error: Optional[BaseException] = None
        self._thread = threading.Thread(target=self._run, name="bridge-source", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._thread.join(timeout)

    def _run(self) -> None:
        connection: Optional[int] = None
        shift: Optional[int] = None  # recorded time -> our clock
        last_due = 0
        early: list[Event] = []  # events before the first sample go out with it
        try:
            for item in self._items:
                if isinstance(item, RawPoseSample):
                    t = item.host_rx_monotonic_ns
                    if shift is None:
                        shift = self._clock() + int(START_DELAY_S * 1e9) - t
                    due = t + shift
                elif isinstance(item, Event):
                    if shift is None:
                        early.append(item)
                        continue
                    due = max(last_due, item.host_monotonic_ns + shift)  # synthetic events carry no time: at once
                else:
                    continue  # recorded operator commands belong to the recorded session
                if not self._wait(due):
                    return
                last_due = due
                for e in (*early, item):
                    if isinstance(e, Event):
                        connection = e.data.get("connection_id") if e.kind == "device_connected" else None
                        self._sink(replace(e, host_monotonic_ns=self._clock()))
                    else:
                        self._sink(replace(e, host_rx_monotonic_ns=due))
                        self.emitted += 1
                early.clear()
        except BaseException as e:  # a broken recording must not look like a quiet sensor
            self.error = e
        finally:
            if connection is not None:
                self._sink(Event("device_disconnected", self._clock(), {"connection_id": connection, "reason": "source_finished"}))
            self.finished.set()

    def _wait(self, due: int) -> bool:
        while self._clock() < due:
            if self._stop.wait(self._drain_s):
                return False
        return not self._stop.is_set()


def connected(connection_id: int = 1) -> Event:
    return Event("device_connected", 0, {"connection_id": connection_id})


def head_motion(t: float) -> tuple[float, float, float, float]:
    """Rest 5 s, then look from key to key and hold each for about 1 s. Made up: exercises the page, says nothing about people."""
    yaws = (0.0, 12.0, 31.0, -12.0, -31.0)
    k, u = divmod(max(0.0, t - 5.0) / 1.5, 1.0)
    a, b = yaws[int(k) % 5], yaws[(int(k) + 1) % 5]
    return quat_from_zyx(100.0 + a + (b - a) * min(1.0, u * 1.5 / 0.4) + 0.002 * math.sin(t * 6.0), 0.0, 0.0)


def synthetic_items(rate_hz: float, duration_s: float) -> Iterator[object]:
    yield connected()
    yield from generate(duration_s, rate_hz=rate_hz, orientation=head_motion)


def trace_items(path: Path, latency_ns: int = 300_000) -> Iterator[object]:
    """A trace written by `npm run trace`: int32 capture time, then int32 device ms and 4 float32 per sample."""
    data = Path(path).read_bytes()
    yield connected()
    previous, extra = None, 0
    for seq, (ms, *q) in enumerate(struct.iter_unpack("<i4f", data[4:])):
        extra = extra + 1 if ms == previous else 0  # G0: a duplicate arrives about 1 ms after its predecessor
        previous = ms
        ns = ms * 1_000_000
        yield RawPoseSample(seq, 1, ns + latency_ns + extra * 1_000_000, DEVICE_T0 + ns, (0.0, 0.0, 0.0, *(f32(v) for v in q)))


def replay_items(session_dir: Path) -> tuple[Iterator[object], dict]:
    """A recorded session's items, and its stream configuration for the stamper."""
    src = ReplaySource(session_dir)
    if not (src.dir / "raw_pose.csv").exists():
        raise ValueError("the session holds no pose samples")
    p = src.stream_config
    interval = p.get("reference_interval_ns")
    return src.items(), {"selected_hz": src.meta.get("imu", {}).get("frequency_selected_hz"),
                         "reference_rate_hz": 1e9 / interval if interval else None}
