"""Run the reference Python GestureFSM on the W0 labelled trace and store its commits (GitHub issue #10).

The gesture code lives on the Phase 2 branch, so this script extracts that exact revision with `git archive`
into a temporary directory and runs its full pipeline (processor, tracking gate, instrument consumer) there.
Nothing in this checkout is changed except the output fixture.

    cd web && npm run trace && cd ..
    python scripts/w0_native_reference.py

Synthetic input only: the result shows what the native logic decides on this trace, not how the glasses behave.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import io
import json
import struct
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
REVISION = "ca0f78094f23e56abea54e07461a6a55ed31dae3"
TRACE = REPO / "web" / ".trace" / "trace.bin"
OUT = REPO / "web" / "test" / "fixtures" / "native-reference.json"
DUPLICATES = TRACE.with_name("duplicates.bin")
STRESS = TRACE.with_name("duplicate-stress.bin")
DUPLICATES_OUT = OUT.with_name("native-duplicates.json")
FILTER = REPO / "src" / "headmusic" / "orientation" / "duplicates.py"
HOST_OFFSET_NS = 1_000_000_000_000
LATENCY_NS = 300_000  # constant arrival delay, so the gate sees fresh data; it does not affect device-time dwell


def run(data: bytes, duplicate_timestamp: str | None = None) -> dict:
    """duplicate_timestamp: None = a clean trace with the defaults; "reset" or "skip" = a trace with duplicates and that native
    setting; "skip_isolated" = this checkout's filter in front of the unchanged native code, which keeps its setting "reset"."""
    from headmusic.config import load_config, reference_rate_hz
    from headmusic.instrument.consumer import InstrumentConsumer
    from headmusic.instrument.fsm import GestureFSM
    from headmusic.instrument.regions import InstrumentConfig
    from headmusic.orientation.processor import OrientationProcessor, ProcessorConfig
    from headmusic.pipeline import Pipeline
    from headmusic.tracking.gate import TrackingGate
    from headmusic.types import Command, Event, RawPoseSample

    isolated = duplicate_timestamp == "skip_isolated"
    cfg = load_config(overrides={"instrument": {"duplicate_timestamp": "reset" if isolated else duplicate_timestamp}}
                      if duplicate_timestamp else None)
    gate = TrackingGate.from_config(cfg)
    icfg = InstrumentConfig.from_config(cfg)
    consumer = InstrumentConsumer(GestureFSM(icfg), gate)
    consumer.max_events_kept = 10**9
    calibrations: list[dict] = []
    consumer_calibration = consumer.on_calibration
    consumer.on_calibration = lambda r: (calibrations.append(r), consumer_calibration(r))
    processor = OrientationProcessor(ProcessorConfig.from_config(cfg))
    pipe = Pipeline(cfg, processor, gate, None, clock=None,
                    fixed_stream_config={"selected_hz": 240, "reference_rate_hz": reference_rate_hz(cfg, "pose", 240)},
                    consumers=[consumer])

    skipped: list[int] = []
    if isolated:
        spec = importlib.util.spec_from_file_location("w0_duplicates", FILTER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        flags = {**cfg["flags"], "duplicate_timestamp": "skip_isolated", "duplicate_isolation_ms": 100}
        duplicates = module.IsolatedDuplicates.from_config({"flags": flags})
        on_pose, process = pipe._on_pose, processor.process

        def watched(raw):
            ps, records = process(raw)
            duplicates.processed(ps)
            return ps, records

        processor.process = watched
        pipe._on_pose = lambda s: skipped.append(s.seq) if duplicates.skips(s) else on_pose(s)

    capture_ms = struct.unpack_from("<i", data, 0)[0]
    items: list[object] = [Event("device_connected", HOST_OFFSET_NS, {"connection_id": 1})]
    captured = False
    for seq, (ms, *q) in enumerate(struct.iter_unpack("<i4f", data[4:])):
        dev = ms * 1_000_000
        host = HOST_OFFSET_NS + dev + LATENCY_NS
        if not captured and ms >= capture_ms:
            captured = True
            items.append(Command("capture_neutral", host, {}, after_seq=seq - 1))
        items.append(RawPoseSample(seq, 1, host, dev, (0.0, 0.0, 0.0, *q)))
    pipe.process_all(items)
    if pipe.stats.get("consumer_error"):
        raise RuntimeError(pipe.stats["consumer_error"])
    accepted = [r for r in calibrations if r["accepted"]]
    if len(accepted) != 1 or (not isolated and bool(pipe.stats["invalid"]) != bool(duplicate_timestamp)) or pipe.stats["gaps"]:
        raise RuntimeError(f"unexpected native run: {pipe.stats}")
    return {
        "revision": REVISION,
        "mappingVersion": icfg.mapping_version(),
        "traceSha256": hashlib.sha256(data).hexdigest(),
        "samples": pipe.stats["pose_samples"],
        "neutralAppliesFromSeq": accepted[0]["applies_from_seq"],
        "skipped": skipped,
        "invalid": pipe.stats["invalid"],
        "commits": [[e["device_ts_raw"] // 1_000_000, e["chord"]] for e in consumer.events
                    if e["event_type"] == "raw_commit"],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--trace", type=Path, help="print the native commits of this trace file as JSON and write no fixture")
    ap.add_argument("--duplicates", choices=["reset", "skip", "skip_isolated"], help="the trace has duplicate timestamps: native setting to use")
    args = ap.parse_args()
    if not args.trace and not (TRACE.is_file() and DUPLICATES.is_file() and STRESS.is_file()):
        print(f"{TRACE.parent} is incomplete: run `npm run trace` in web/ first", file=sys.stderr)
        return 2
    archive = subprocess.run(["git", "archive", REVISION, "src"], cwd=REPO, check=True, capture_output=True).stdout
    with tempfile.TemporaryDirectory() as tmp:
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(tmp, filter="data")
        sys.path.insert(0, str(Path(tmp) / "src"))
        if args.trace:
            print(json.dumps(run(args.trace.read_bytes(), args.duplicates)["commits"]))
            return 0
        result = run(TRACE.read_bytes())
        data = DUPLICATES.read_bytes()
        duplicates = {policy: run(data, policy)["commits"] for policy in ("reset", "skip")}
        stress = run(STRESS.read_bytes(), "skip_isolated")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    commits = result.pop("commits")
    del result["skipped"], result["invalid"]  # nothing to skip in the clean trace
    head = json.dumps(result, indent=1)[:-2]
    OUT.write_text(head + ',\n "commits": [\n  ' + ",\n  ".join(json.dumps(c) for c in commits) + "\n ]\n}\n",
                   encoding="utf-8")
    duplicates["stressCommits"] = stress["commits"]
    rows = [f' "{k}": [\n  ' + ",\n  ".join(json.dumps(c) for c in v) + "\n ]" for k, v in duplicates.items()]
    DUPLICATES_OUT.write_text(f'{{\n "revision": "{REVISION}",\n "traceSha256": "{hashlib.sha256(data).hexdigest()}",\n'
                              f' "stressSha256": "{stress["traceSha256"]}",\n "stressNeutralAppliesFromSeq": {stress["neutralAppliesFromSeq"]},\n'
                              f' "stressInvalid": {stress["invalid"]},\n "stressSkipped": {json.dumps(stress["skipped"])},\n'
                              + ",\n".join(rows) + "\n}\n", encoding="utf-8")
    print(f"{result['samples']} samples, {len(commits)} native commits -> {OUT.relative_to(REPO)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
