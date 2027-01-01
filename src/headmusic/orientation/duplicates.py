"""Isolated duplicate timestamps: PREPARED, OFF BY DEFAULT. Adoption waits for fixture evidence (research question Q12).

Now and then the glasses deliver one extra sample with the previous sample's device timestamp (G0: 61 in 600 s at 240 Hz). By
default ("reset") it is invalid, so it interrupts a gesture and fails a running neutral capture. With "skip_isolated" such a sample
is passed over if the repeated timestamp is its ONLY fault and it stands alone. It then never reaches the processor, the neutral
capture, the tracking gate or a gesture: it advances nothing, resets nothing and does not renew the age of the data.

The page (web/src/core/engine.ts, `skippable`) has the same rule. tests/data/isolated_duplicates.json is checked by both sides.
"""
from __future__ import annotations

import math
from typing import Optional

from headmusic.orientation import flags as F
from headmusic.orientation.quaternion import angle_deg, norm
from headmusic.types import ProcessedSample, RawPoseSample

POLICIES = ("reset", "skip_isolated")


class IsolatedDuplicates:
    """Stands in front of the processor: ask `skips` for each raw sample, and report each processed one to `processed`."""

    def __init__(self, tau_jump_deg: float, eps_zero: float, isolation_ns: int) -> None:
        self._tau_jump_deg, self._eps_zero, self._isolation_ns = tau_jump_deg, eps_zero, isolation_ns
        self._last: Optional[ProcessedSample] = None
        self._last_seq = -1  # of the last sample, skipped or not
        self._skipped_at: Optional[int] = None  # device time of the last skipped sample of this connection

    @classmethod
    def from_config(cls, cfg: dict) -> Optional["IsolatedDuplicates"]:
        """None for "reset", which is also the meaning of a recorded configuration without the option."""
        f = cfg["flags"]
        policy = f.get("duplicate_timestamp", "reset")
        if policy not in POLICIES:
            raise ValueError(f"flags.duplicate_timestamp must be one of {', '.join(POLICIES)}, not {policy!r}")
        if policy == "reset":
            return None
        return cls(float(f["tau_jump_deg"]), float(f["eps_zero"]), int(float(f["duplicate_isolation_ms"]) * 1_000_000))

    def skips(self, raw: RawPoseSample) -> bool:
        last = self._last
        if last is None or not last.valid or raw.connection_id != last.connection_id or raw.device_ts_raw != last.device_ts_raw:
            return False
        if raw.seq != self._last_seq + 1:
            return False  # a sample was lost in between
        q = raw.sdk_quat
        if not all(math.isfinite(v) for v in q):
            return False
        n = norm(q)
        if n < self._eps_zero or angle_deg(last.quat, tuple(v / n for v in q)) > self._tau_jump_deg:
            return False
        if self._skipped_at is not None and raw.device_ts_raw - self._skipped_at <= self._isolation_ns:
            return False
        self._last_seq, self._skipped_at = raw.seq, raw.device_ts_raw
        return True

    def processed(self, ps: ProcessedSample) -> None:
        if self._last is not None and ps.connection_id != self._last.connection_id:
            self._skipped_at = None
        self._last, self._last_seq = ps, ps.seq

    def row(self, raw: RawPoseSample) -> ProcessedSample:
        """The processed row of a skipped sample: invalid and without an orientation. The files keep one row per raw sample."""
        last = self._last
        return ProcessedSample(
            seq=raw.seq, connection_id=raw.connection_id, host_rx_monotonic_ns=raw.host_rx_monotonic_ns, device_ts_raw=raw.device_ts_raw,
            dt_device_ns=0, dt_host_ns=raw.host_rx_monotonic_ns - last.host_rx_monotonic_ns, quat=None, quat_rel=None, euler_display=None,
            valid=False, flags=(F.TS_DUPLICATE,), neutral_calibration_id=last.neutral_calibration_id)
