"""Wire format, version 1: JSON text. Times are decimal strings in ns, as they can exceed a JavaScript number's exact range.

Nothing here identifies a device: no serial number or hash, firmware, product id, path or log text is ever sent.
"""
from __future__ import annotations

import json
import math
from typing import Any, Optional

from headmusic.bridge.stamper import StampedSample, StreamEnd, StreamStart

VERSION = 1
MAX_MESSAGE_BYTES = 1024  # from the page: hello, ping and ack are tiny


class ProtocolError(Exception):
    """The page sent something else than version 1 defines. The connection ends; nothing is guessed."""


def _dump(d: dict) -> str:
    return json.dumps(d, separators=(",", ":"), allow_nan=False)


def welcome(source_kind: str, diagnostics: bool) -> str:
    return _dump({"type": "welcome", "version": VERSION, "source": source_kind, "diagnostics": diagnostics})


def pong(t0: float, host_ns: int) -> str:
    return _dump({"type": "pong", "t0": t0, "host": str(host_ns)})


def stream_start(s: StreamStart) -> str:
    return _dump({"type": "stream_start", "connection": s.connection_id, "requested_hz": s.requested_hz,
                  "selected_hz": s.selected_hz, "sample_interval_ms": s.sample_interval_ns / 1e6})


def stream_end(s: StreamEnd) -> str:
    return _dump({"type": "stream_end", "reason": s.reason})


def samples(batch: list[StampedSample], sent_ns: int, diagnostics: bool) -> str:
    rows = [[s.raw.seq, str(s.raw.device_ts_raw), str(s.produced_ns),
             *(v if math.isfinite(v) else None for v in s.raw.sdk_quat)] for s in batch]
    d: dict[str, Any] = {"type": "samples", "sent": str(sent_ns), "rows": rows}
    if diagnostics:
        d["rx"] = [str(s.raw.host_rx_monotonic_ns) for s in batch]
        d["flags"] = {str(s.raw.seq): list(s.flags) for s in batch if s.flags}
    return _dump(d)


def status(dropped: int, queued: int, diagnostics: Optional[dict]) -> str:
    d: dict[str, Any] = {"type": "status", "dropped": dropped, "queued": queued}
    if diagnostics is not None:
        d["diagnostics"] = diagnostics
    return _dump(d)


def parse(text: object) -> dict:
    """A message of the page: {"type": "hello" | "ping" | "ack", ...} with checked fields."""
    if not isinstance(text, str):
        raise ProtocolError("text expected")
    try:
        d = json.loads(text)
    except ValueError:
        raise ProtocolError("not JSON") from None
    if not isinstance(d, dict):
        raise ProtocolError("object expected")
    kind = d.get("type")
    if kind == "hello" and _int(d.get("version")) and isinstance(d.get("token"), str):
        return d
    if kind == "ping" and isinstance(d.get("t0"), (int, float)) and not isinstance(d["t0"], bool) and math.isfinite(d["t0"]):
        return d
    if kind == "ack" and _int(d.get("n")) and d["n"] > 0:
        return d
    raise ProtocolError("unknown or malformed message")


def _int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)
