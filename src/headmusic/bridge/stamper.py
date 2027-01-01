"""Adds the estimated production time to pose samples, and optional diagnostics. Judges and drops nothing.

The estimate is the one the tracking gate uses (headmusic.tracking.gate): device_ts + o_min. The gate and the processor run here
unchanged, so the rule exists once. They see no neutral command, so no orientation reference is ever formed.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import Optional, Union

from headmusic.config import reference_rate_hz
from headmusic.orientation.flags import INVALIDATING
from headmusic.orientation.processor import OrientationProcessor, ProcessorConfig
from headmusic.tracking.gate import TrackingGate
from headmusic.types import Event, RawPoseSample


@dataclass(frozen=True, slots=True)
class StampedSample:
    raw: RawPoseSample
    produced_ns: int  # host clock
    flags: tuple[str, ...]  # native findings that invalidate the sample, or a gap before it: diagnostics only


@dataclass(frozen=True, slots=True)
class StreamStart:
    connection_id: int
    requested_hz: int
    selected_hz: int
    sample_interval_ns: float


@dataclass(frozen=True, slots=True)
class StreamEnd:
    connection_id: int
    reason: str


Item = Union[StampedSample, StreamStart, StreamEnd]


class Stamper:
    """Turns the items of an acquisition source into bridge items. One thread, the source's."""

    def __init__(self, cfg: dict, stream: Optional[dict] = None) -> None:
        """stream: selected_hz and reference_rate_hz of a source that does not report them on connection."""
        self.cfg = cfg
        self._stream = stream or {}
        self._processor = OrientationProcessor(ProcessorConfig.from_config(cfg))
        self._gate = TrackingGate.from_config(cfg)
        self._last: Optional[tuple[int, int]] = None  # device time and production time of the last valid sample
        self.counts: Counter[str] = Counter()
        self.max_lateness_ns = 0

    def feed(self, item: object) -> Optional[Item]:
        if isinstance(item, RawPoseSample):
            return self._sample(item)
        if isinstance(item, Event):
            self._gate.on_event(item)
            if item.kind == "device_connected":
                return self._start(item)
            if item.kind == "device_disconnected":
                return StreamEnd(int(item.data["connection_id"]), str(item.data.get("reason", "disconnected")))
            if item.kind == "source_stopped":
                return StreamEnd(-1, "source_stopped")
        return None  # commands, logs and raw IMU samples are not the page's business

    def _start(self, e: Event) -> StreamStart:
        self._last = None
        requested = int(e.data.get("frequency_requested_hz") or self.cfg["imu"]["frequency_requested_hz"])
        selected = int(e.data.get("frequency_selected_hz") or self._stream.get("selected_hz") or requested)
        rate = self._stream.get("reference_rate_hz") or reference_rate_hz(self.cfg, "pose", selected) or float(selected)
        self._processor.configure_stream(selected, rate)
        return StreamStart(int(e.data["connection_id"]), requested, selected, 1e9 / rate)

    def _sample(self, raw: RawPoseSample) -> StampedSample:
        ps, _ = self._processor.process(raw)
        self._gate.on_sample(ps)
        dev, host = raw.device_ts_raw, raw.host_rx_monotonic_ns
        if ps.valid:
            age = self._gate.status(host).age_ns
            produced = host - age if age is not None else host  # None: a late sample of an earlier connection
            self._last = (dev, produced)
            self.max_lateness_ns = max(self.max_lateness_ns, host - produced)
        else:
            # An invalid sample never moves the baseline. Without a valid one before it, arrival is all that is known.
            produced = self._last[1] + dev - self._last[0] if self._last else host
        flags = tuple(f for f in ps.flags if f in INVALIDATING or f == "gap_before")
        self.counts["samples"] += 1
        self.counts.update(flags)
        return StampedSample(raw, produced, flags)
