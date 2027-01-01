# W0 web diagnostics

Chromium page that shows VITURE Pro head pose together with the evidence for its freshness (issue #10). Feasibility only: no
audio and no gameplay. Results: [docs/w0-report.md](../docs/w0-report.md).

**With the VITURE Web SDK the page shows `UNVERIFIED` and blocks control.** The SDK gives no proof that a pose is new.
The demo sources show how a source with sequence numbers and production times behaves.

## Run

Node ≥ 22.18, desktop Chrome or Chromium.

```bash
npm ci
```
```bash
npm run dev
```

Open http://localhost:5173. The demo motions and recordings need neither glasses nor SDK.

**Native adapter, no glasses needed.** From the repository root, once `pip install -e .[bridge]` has run:

```bash
headmusic bridge --source synthetic
```

Choose "Native adapter on this computer", enter the port and token it prints, and press Connect. `--source replay --session <folder>`
plays a recorded session; `--diagnostics` adds the native findings. It listens on this computer only and never opens the glasses.

**Glasses** (only for an approved run, see [the checklist](../docs/w0-fixture-checklist.md)): put
`VITURE_XR_Glasses_SDK_for_Web.zip` (2.4.2) in `sdk/`, run `python scripts/setup_web_sdk.py` from the repository root, choose
"VITURE Pro, Web SDK", then Load SDK and Connect. The SDK is served from `vendor/` on localhost and is never committed or
built in.

| Key | Action |
|---|---|
| `N` | Capture neutral (3 s, hold still) |
| `R` | Reset calibration |
| `Space` | Marker |
| `Esc` | Stop output; needs Re-arm |
| `F` | Fullscreen; leaving it any other way also stops output |

## Check

| Command | Purpose |
|---|---|
| `npm test` | All tests, no hardware. The real-adapter tests are skipped without Python, NumPy and `websockets`; `HEADMUSIC_PYTHON` names another Python |
| `npm run typecheck` | Strict TypeScript |
| `npm run report` | Agreement and delay tables of the report |
| `npm run trace` | Writes the traces that `scripts/w0_native_reference.py` feeds to the Python FSM |
| `npm run build`, then `npm run benchmark` | Ten minutes through the real adapter, in Node and headless Chromium. Linux only |

## Export

A zip, saved locally, with no serial number or other device identifier. "Exported recording" replays it and says whether every
event was reproduced.

| File | Content |
|---|---|
| `session.json` | Configuration, sources, clocks, and why data is missing |
| `poses.csv` | Each pose received, with flags, evidence and neutral-relative angles |
| `reports.csv` | HID report arrivals, no payload; only when observed |
| `frames.csv` | Animation frames and the page's work per frame |
| `events.jsonl` | Inputs, logical events and page errors, in order |
| `summary.json` | Cadence, stationary metrics if declared, acceptance |

## Layout

```
src/core/     freshness, neutral, gate and gesture: pure, no clock, no DOM
src/live/     Web SDK session, HID listener, SDK loader, native adapter source and clock mapping
src/record/   recording, export, import, summary
src/replay/   labelled trace, frame schedules, faults, duplicates, batched transport, scoring
src/app/      page and 3D view
tools/        trace export, report, adapter client and benchmark
```
