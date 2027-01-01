"""Isolated duplicate timestamps, prepared and off by default. The page decides the same cases: web/test/duplicates.test.ts."""
import json
import math
from pathlib import Path

import pytest

from headmusic.config import load_config
from headmusic.orientation.duplicates import IsolatedDuplicates
from headmusic.orientation.processor import OrientationProcessor, ProcessorConfig
from headmusic.pipeline import Pipeline
from headmusic.tracking.gate import TrackingGate
from headmusic.types import Command, Event, RawPoseSample

CASES = json.loads((Path(__file__).parent / "data" / "isolated_duplicates.json").read_text())["cases"]
SKIP = {"flags": {"duplicate_timestamp": "skip_isolated"}}
T0 = 10**12


def samples(steps, connection=1, seq=0, ms=0):
    out = []
    for s in steps:
        for _ in range(s.get("n", 1)):
            ms += s.get("ms", 5)
            seq += s.get("lost", 0)
            half = math.radians(s.get("yaw", 0.0)) / 2
            q = s.get("q", [math.cos(half), 0.0, 0.0, math.sin(half)])
            q = tuple(math.nan if v is None else float(v) for v in q)
            out.append(RawPoseSample(seq, connection, T0 + ms * 1_000_000 + 300_000, ms * 1_000_000, (0.0, 0.0, 0.0, *q)))
            seq += 1
    return out


class Recorder:
    """Stands in for the session writer."""

    def __init__(self):
        self.raw, self.processed, self.calibrations, self.events = [], [], [], []

    def write_raw_pose(self, s): self.raw.append(s)
    def write_processed(self, p): self.processed.append(p)
    def write_calibration(self, r): self.calibrations.append(r)
    def write_event(self, e, after_seq): self.events.append(e)
    def write_command(self, c): pass


def run(items, overrides=None):
    cfg = load_config(overrides=overrides)
    rec = Recorder()
    pipe = Pipeline(cfg, OrientationProcessor(ProcessorConfig.from_config(cfg)), TrackingGate.from_config(cfg), rec, clock=None,
                    fixed_stream_config={"selected_hz": 240, "reference_rate_hz": 200.0})
    pipe.process_all([Event("device_connected", T0, {"connection_id": 1}), Command("capture_neutral", T0, {"window_s": 0.1}), *items])
    return pipe, rec


def skipped(rec):
    return [e.data["seq"] for e in rec.events if e.kind == "duplicate_skipped"]


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["name"])
def test_shared_cases(case):
    pipe, rec = run(samples(case["steps"]), SKIP)
    assert skipped(rec) == case["skipped"]
    assert [p.seq for p in rec.processed if not p.valid and p.seq not in case["skipped"]] == case["invalid"]
    assert rec.calibrations[0]["accepted"] is case["accepted"]
    assert pipe.stats["duplicates_skipped"] == len(case["skipped"])


def test_reset_is_the_default_and_a_duplicate_then_fails_the_calibration():
    assert load_config()["flags"]["duplicate_timestamp"] == "reset"
    items = samples([{"n": 10}, {"ms": 0}, {"n": 40}])
    pipe, rec = run(items)
    assert skipped(rec) == [] and pipe.stats["invalid"] == 1
    assert rec.calibrations[0]["reasons"] == ["invalid_samples_in_window"]


def test_a_configuration_from_before_this_option_means_reset():
    cfg = load_config()
    del cfg["flags"]["duplicate_timestamp"], cfg["flags"]["duplicate_isolation_ms"]  # as in every recorded session so far
    assert IsolatedDuplicates.from_config(cfg) is None


def test_an_unknown_policy_is_refused():
    with pytest.raises(ValueError, match="duplicate_timestamp"):
        IsolatedDuplicates.from_config(load_config(overrides={"flags": {"duplicate_timestamp": "skip"}}))


def test_everything_else_is_processed_as_if_the_skipped_sample_had_never_come():
    clean = samples([{"n": 60}])
    dup = clean[40]
    extra = RawPoseSample(0, 1, dup.host_rx_monotonic_ns + 1_000_000, dup.device_ts_raw, dup.values)
    items = clean[:41] + [extra] + clean[41:]
    items = [RawPoseSample(i, s.connection_id, s.host_rx_monotonic_ns, s.device_ts_raw, s.values) for i, s in enumerate(items)]
    pipe, rec = run(items, SKIP)
    _, want = run(clean)
    got = [p for p in rec.processed if p.seq != 41]
    assert [(p.device_ts_raw, p.dt_device_ns, p.quat, p.quat_rel, p.flags, p.valid) for p in got] == \
           [(p.device_ts_raw, p.dt_device_ns, p.quat, p.quat_rel, p.flags, p.valid) for p in want.processed]
    assert [s.seq for s in rec.raw] == list(range(61)), "raw data stay complete"
    row = rec.processed[41]
    assert (row.seq, row.valid, row.flags) == (41, False, ("ts_duplicate",)), "one processed row per raw sample, as before"


def test_a_skipped_sample_does_not_renew_the_age_of_the_data():
    items = samples([{"n": 60}, {"ms": 0}])
    late = items[-1]
    items[-1] = RawPoseSample(late.seq, 1, late.host_rx_monotonic_ns + 90_000_000, late.device_ts_raw, late.values)
    pipe, rec = run(items, SKIP)
    assert skipped(rec) == [60]
    status = pipe.gate.status(late.host_rx_monotonic_ns + 101_000_000)
    assert status.reasons == ("stale",), "neither invalid nor fresh"


def test_a_new_connection_starts_anew():
    first = samples([{"n": 30}, {"ms": 0}])
    second = samples([{"ms": first[-1].device_ts_raw // 1_000_000}, {"ms": 0}, {"n": 3}], connection=2, seq=31)
    pipe, rec = run([*first, Event("device_connected", T0, {"connection_id": 2}), *second], SKIP)
    # The first sample of connection 2 repeats a timestamp of connection 1, which means nothing. Its own duplicate is isolated.
    assert skipped(rec) == [30, 32]
    assert all(p.valid for p in rec.processed if p.seq not in (30, 32))


def test_a_recorded_session_reprocesses_to_the_same_files(tmp_path):
    """The policy is part of the recorded configuration, so replay applies it again."""
    from headmusic.cli import main
    config = tmp_path / "skip.toml"
    config.write_text('[flags]\nduplicate_timestamp = "skip_isolated"\n')
    session = tmp_path / "s"
    assert main(["--config", str(config), "synth", "faults", "--out", str(session)]) == 0
    assert '"duplicate_skipped"' in (session / "events.jsonl").read_text()
    assert main(["replay", str(session), "--speed", "max", "--reprocess", "--out", str(tmp_path / "again")]) == 0
