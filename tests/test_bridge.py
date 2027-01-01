"""Native pose adapter without glasses: stamper, queue, protocol, server, paced sources."""
import asyncio
import json
import math
import threading
import time

import pytest

from headmusic.acquisition.synthetic import SCENARIOS, generate, with_device_ts
from headmusic.bridge import protocol as P
from headmusic.bridge.queue import SampleQueue
from headmusic.bridge.server import BridgeServer, check_origin
from headmusic.bridge.sources import PacedSource, connected, replay_items, synthetic_items
from headmusic.bridge.stamper import StampedSample, Stamper, StreamEnd, StreamStart
from headmusic.orientation.processor import OrientationProcessor, ProcessorConfig
from headmusic.tracking.gate import TrackingGate
from headmusic.types import Event, RawPoseSample

ORIGIN = "http://localhost:5173"


def sample(seq, t_ms=None, q=(1.0, 0.0, 0.0, 0.0)):
    t = int((seq * 5 if t_ms is None else t_ms) * 1e6)
    return StampedSample(RawPoseSample(seq, 1, t, t, (0.0, 0.0, 0.0, *q)), t, ())


# ------------------------------------------------------------------ stamper
def test_production_times_are_the_gates_own(cfg):
    """Every scenario: now - produced equals the age that a separate, unmodified gate reports."""
    for name, make in SCENARIOS.items():
        stamper, processor, gate = Stamper(cfg), OrientationProcessor(ProcessorConfig.from_config(cfg)), TrackingGate.from_config(cfg)
        processor.configure_stream(240, 202.483)
        for item in make().items():
            out = stamper.feed(item)
            if isinstance(item, Event):
                gate.on_event(item)
            if not isinstance(item, RawPoseSample):
                continue
            ps, _ = processor.process(item)
            gate.on_sample(ps)
            if ps.valid:
                assert item.host_rx_monotonic_ns - out.produced_ns == gate.status(item.host_rx_monotonic_ns).age_ns, name
            assert out.raw is item, "the sample itself is passed on untouched"


def test_invalid_samples_are_forwarded_and_do_not_move_the_estimate(cfg):
    s = generate(1.0)
    s[100] = with_device_ts(s[100], s[99].device_ts_raw)
    stamper = Stamper(cfg)
    stamper.feed(connected())
    out = [stamper.feed(x) for x in s]
    assert len(out) == len(s)
    assert out[100].flags == ("ts_duplicate",)
    assert out[100].produced_ns == out[99].produced_ns
    clean = Stamper(cfg)
    clean.feed(connected())
    assert [o.produced_ns for o in out[101:]] == [clean.feed(x).produced_ns for x in s if x.seq != 100][100:]


def test_stream_start_has_the_measured_interval_and_no_identifier(cfg):
    e = Event("device_connected", 0, {"connection_id": 3, "sn_hash": "SECRET", "firmware": "FW", "pid": "0x101D",
                                      "frequency_requested_hz": 240, "frequency_selected_hz": 120})
    out = Stamper(cfg).feed(e)
    assert out == StreamStart(3, 240, 120, pytest.approx(1e9 / 112.342))
    text = P.stream_start(out)
    assert not any(x in text for x in ("SECRET", "FW", "101D"))


def test_production_times_follow_a_device_clock_that_restarts_on_replug(cfg):
    """G0 R7: with the old baseline, every sample after a replug would look hours old."""
    stamper = Stamper(cfg)
    stamper.feed(connected(1))
    for x in generate(0.5):
        stamper.feed(x)
    stamper.feed(Event("device_disconnected", 0, {"connection_id": 1, "reason": "usb_device_removed"}))
    stamper.feed(connected(2))
    for x in generate(0.5, seq0=1000):
        x = RawPoseSample(x.seq, 2, x.host_rx_monotonic_ns + 10**10, x.device_ts_raw - 7_200 * 10**9, x.values)
        out = stamper.feed(x)
        assert 0 <= x.host_rx_monotonic_ns - out.produced_ns < 5e6


def test_late_sample_is_stamped_late(cfg):
    """G0 R9: a sample that arrives 29.9 s late keeps its old production time."""
    s = generate(1.0)
    stamper = Stamper(cfg)
    stamper.feed(connected())
    for x in s[:-1]:
        last = stamper.feed(x)
    late = RawPoseSample(s[-1].seq, 1, s[-1].host_rx_monotonic_ns + 29_900_000_000, s[-1].device_ts_raw, s[-1].values)
    out = stamper.feed(late)
    assert 0 < out.produced_ns - last.produced_ns < 15e6  # one sample later, plus 200 ppm of 29.9 s


# ------------------------------------------------------------------ queue
def test_queue_drops_the_oldest_and_leaves_a_hole():
    q = SampleQueue(3)
    q.open()
    for i in range(5):
        q.put(sample(i))
    assert [s.raw.seq for s in q.take(10)] == [2, 3, 4]
    assert (q.dropped, q.high_water, len(q)) == (2, 3, 0)


def test_queue_never_drops_a_stream_start_or_end():
    q = SampleQueue(1)
    start = StreamStart(1, 240, 240, 5e6)
    q.open(start)
    q.put(sample(0))
    q.put(StreamEnd(1, "x"))
    q.put(sample(1))
    assert [type(x).__name__ for x in q.take(10)] == ["StreamStart", "StreamEnd", "StampedSample"]


def test_queue_take_respects_the_credit_and_keeps_nothing_without_a_client():
    q = SampleQueue(10)
    q.put(sample(0))
    assert q.take(10) == [] and q.dropped == 0
    q.open()
    for i in range(4):
        q.put(sample(i))
    assert [s.raw.seq for s in q.take(3)] == [0, 1, 2]
    assert q.take(0) == []
    q.close()
    assert q.take(10) == []


def test_producer_never_waits_for_a_stuck_consumer():
    q = SampleQueue(50)
    q.open()
    worst = 0.0
    for i in range(20_000):
        t = time.perf_counter()
        q.put(sample(i))
        worst = max(worst, time.perf_counter() - t)
    assert worst < 0.1 and len(q) == 50 and q.dropped == 19_950


# ------------------------------------------------------------------ protocol
def test_samples_message_is_exact():
    big = 9_007_199_254_740_993  # not representable in a JavaScript number
    s = StampedSample(RawPoseSample(7, 1, big, big, (0.0, 0.0, 0.0, math.nan, math.inf, -0.0, 0.10000000149011612)), big, ("nonfinite",))
    d = json.loads(P.samples([s], big, diagnostics=False))
    assert d == {"type": "samples", "sent": str(big), "rows": [[7, str(big), str(big), None, None, -0.0, 0.10000000149011612]]}
    assert json.loads(P.samples([s], big, diagnostics=True))["flags"] == {"7": ["nonfinite"]}


@pytest.mark.parametrize("text", ["", "x", "[]", "{}", b"{}", '{"type":"start"}', '{"type":"ack","n":0}', '{"type":"ack","n":true}',
                                  '{"type":"ack","n":1.5}', '{"type":"ping"}', '{"type":"ping","t0":"1"}', '{"type":"ping","t0":NaN}',
                                  '{"type":"hello","version":"1","token":"x"}', '{"type":"hello","version":1}'])
def test_malformed_messages_are_refused(text):
    with pytest.raises(P.ProtocolError):
        P.parse(text)


@pytest.mark.parametrize("origin", ["http://example.com", "https://localhost.example.com", "null", "http://localhost:5173/", "file://", "*",
                                    "http://192.168.1.5:5173", "http://x@localhost:5173"])
def test_only_localhost_pages_can_be_allowed(origin):
    with pytest.raises(ValueError):
        check_origin(origin)


# ------------------------------------------------------------------ server
ws_client = pytest.importorskip("websockets.asyncio.client", reason="optional: pip install -e .[bridge]")
from websockets.exceptions import ConnectionClosed, InvalidStatus  # noqa: E402


def with_server(cfg, body, **kw):
    """Runs `body(server, url)` against a real server on a free port."""
    async def main():
        server = BridgeServer(Stamper(cfg), "synthetic", port=0, **kw)
        stop, port = asyncio.Event(), asyncio.get_running_loop().create_future()
        task = asyncio.create_task(server.serve(stop, port.set_result))
        try:
            return await asyncio.wait_for(body(server, f"ws://127.0.0.1:{await port}"), 20)
        finally:
            stop.set()
            await task
    return asyncio.run(main())


def hello(server, **kw):
    return json.dumps({"type": "hello", "version": 1, "token": server.token, **kw})


async def read(ws, kind):
    while True:
        d = json.loads(await ws.recv())
        if d["type"] == kind:
            return d


def feed(server, n, seq0=0):
    for s in generate(n / 200, rate_hz=200, seq0=seq0):
        server.sink(s)


def test_a_page_gets_the_running_stream_from_now_on_and_every_sample_once(cfg):
    async def body(server, url):
        server.sink(connected(4))
        feed(server, 100)  # nobody is listening
        async with ws_client.connect(url, origin=ORIGIN) as ws:
            await ws.send(hello(server))
            assert await read(ws, "welcome") == {"type": "welcome", "version": 1, "source": "synthetic", "diagnostics": False}
            assert (await read(ws, "stream_start"))["connection"] == 4
            feed(server, 40, seq0=100)
            got = []
            while len(got) < 40:
                got += [r[0] for r in (await read(ws, "samples"))["rows"]]
            assert got == list(range(100, 140))
            server.sink(Event("device_disconnected", 0, {"connection_id": 4, "reason": "usb_device_removed"}))
            assert (await read(ws, "stream_end"))["reason"] == "usb_device_removed"
            assert server.queue.dropped == 0
    with_server(cfg, body)


def test_a_page_that_stops_acknowledging_gets_one_limit_then_the_newest(cfg):
    """Transport backlog: socket buffers would hide it for minutes, acknowledgements do not."""
    async def body(server, url):
        server.sink(connected())
        async with ws_client.connect(url, origin=ORIGIN) as ws:
            await ws.send(hello(server))
            await read(ws, "stream_start")
            for i in range(20):  # 1000 samples = 5 s
                feed(server, 50, seq0=i * 50)
                await asyncio.sleep(0.01)
            got = []
            while len(got) < server.limit:
                got += [r[0] for r in (await read(ws, "samples"))["rows"]]
            assert got == list(range(server.limit))
            s = await read(ws, "status")
            assert s["queued"] == server.limit and s["dropped"] == 1000 - 2 * server.limit
            await ws.send(json.dumps({"type": "ack", "n": server.limit}))
            rest = []
            while len(rest) < server.limit:
                rest += [r[0] for r in (await read(ws, "samples"))["rows"]]
            assert rest == list(range(1000 - server.limit, 1000)), "the newest ones, after one hole"
    with_server(cfg, body)


def test_ping_answers_with_host_time_even_during_a_backlog(cfg):
    async def body(server, url):
        server.sink(connected())
        async with ws_client.connect(url, origin=ORIGIN) as ws:
            await ws.send(hello(server))
            feed(server, 500)
            before = time.perf_counter_ns()
            await ws.send('{"type":"ping","t0":12.5}')
            d = await read(ws, "pong")
            assert d["t0"] == 12.5 and before <= int(d["host"]) <= time.perf_counter_ns()
    with_server(cfg, body)


def test_refusals(cfg):
    async def closed_with(ws):
        with pytest.raises(ConnectionClosed) as e:
            while True:
                await ws.recv()
        return e.value.rcvd.code, e.value.rcvd.reason

    async def body(server, url):
        for kw in ({"origin": "http://evil.example"}, {"origin": "http://localhost:9999"}, {}):
            with pytest.raises(InvalidStatus) as e:
                await ws_client.connect(url, **kw)
            assert e.value.response.status_code == 403
        port = server.port
        with pytest.raises(InvalidStatus) as e:  # DNS rebinding: a foreign name for this address
            await ws_client.connect(f"ws://rebound.example:{port}", host="127.0.0.1", port=port, origin=ORIGIN)
        assert e.value.response.status_code == 403
        for message, answer in [(hello(server, token="0" * 16), (4001, "wrong token")), (hello(server, version=2), (4001, "unsupported version")),
                                ('{"type":"ping","t0":1}', (4002, "hello expected")), ("nonsense", (4002, "not JSON"))]:
            async with ws_client.connect(url, origin=ORIGIN) as ws:
                await ws.send(message)
                assert await closed_with(ws) == answer
        async with ws_client.connect(url, origin=ORIGIN) as first:
            await first.send(hello(server))
            await read(first, "welcome")
            async with ws_client.connect(url, origin=ORIGIN) as second:
                await second.send(hello(server))
                assert await closed_with(second) == (4001, "another page is connected")
            await first.send('{"type":"ping","t0":1}')
            await read(first, "pong")  # undisturbed
            await first.send('{"type":"ack","n":1}')
            assert await closed_with(first) == (4002, "more samples acknowledged than sent")
        async with ws_client.connect(url, origin=ORIGIN) as again:  # the place is free again
            await again.send(hello(server))
            await read(again, "welcome")
    with_server(cfg, body)


def test_the_server_listens_on_this_computer_only(cfg):
    async def body(server, url):
        import socket
        for family, addr in {(i[0], i[4][0]) for i in socket.getaddrinfo(socket.gethostname(), None)}:
            if addr.startswith("127.") or addr == "::1":
                continue
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(1)
                assert s.connect_ex((addr, server.port)) != 0
    with_server(cfg, body)
    with pytest.raises(TypeError):
        BridgeServer(Stamper(cfg), "synthetic", host="0.0.0.0")


def test_diagnostics_are_optional_and_describe_the_same_samples(cfg):
    trace = SCENARIOS["faults"]()

    def run(diagnostics):
        async def body(server, url):
            async with ws_client.connect(url, origin=ORIGIN) as ws:
                await ws.send(hello(server))
                await read(ws, "welcome")
                messages, n = [], 0
                items = trace.items()
                for i in range(0, len(items), 20):
                    for x in items[i:i + 20]:
                        server.sink(x)
                    want = sum(isinstance(x, RawPoseSample) for x in items[i:i + 20])
                    while want:
                        m = await read(ws, "samples")
                        messages.append(m)
                        want -= len(m["rows"])
                        await ws.send(json.dumps({"type": "ack", "n": len(m["rows"])}))
                return messages, await read(ws, "status")
        return with_server(cfg, body, diagnostics=diagnostics)

    plain, status = run(False)
    assert "diagnostics" not in status and not any({"rx", "flags"} & m.keys() for m in plain)
    full, status = run(True)
    assert [r for m in plain for r in m["rows"]] == [r for m in full for r in m["rows"]]
    flags = {int(k): v for m in full for k, v in m["flags"].items()}
    for kind, seqs in trace.info["positions"].items():
        if kind != "norm_deviation":  # informative only, it does not invalidate
            assert all(kind in flags[s] for s in seqs)
    assert status["diagnostics"]["ts_duplicate"] == 1 and status["diagnostics"]["samples"] == len(trace.samples)


# ------------------------------------------------------------------ sources
def collect(items, **kw):
    out, done = [], threading.Event()
    src = PacedSource(items, lambda x: out.append((time.perf_counter_ns(), x)), 0.005, **kw)
    src.start()
    assert src.finished.wait(10)
    return out, src


def test_paced_source_runs_in_real_time_on_our_clock_and_ends_the_stream(cfg):
    out, src = collect(synthetic_items(202.483, 0.5))
    assert isinstance(out[0][1], Event) and out[-1][1].data["reason"] == "source_finished"
    samples = [(t, x) for t, x in out if isinstance(x, RawPoseSample)]
    assert len(samples) == src.emitted == 101
    late = [t - x.host_rx_monotonic_ns for t, x in samples]
    assert min(late) >= 0 and sorted(late)[50] < 15e6
    assert src.error is None
    assert 0.45 < (samples[-1][0] - samples[0][0]) / 1e9 < 1.0, "played at its own pace"


def test_replay_keeps_events_in_place_and_restamps_samples(cfg, tmp_path):
    from headmusic.cli import main
    assert main(["synth", "reconnect", "--out", str(tmp_path / "s")]) == 0
    items, stream = replay_items(tmp_path / "s")
    items = list(items)
    assert stream == {"selected_hz": 240, "reference_rate_hz": pytest.approx(202.5)}
    first = [x for x in items if isinstance(x, RawPoseSample) and x.connection_id == 1]
    second = [x for x in items if isinstance(x, RawPoseSample) and x.connection_id == 2]
    cut = [x for x in items if isinstance(x, Event) or x in first[-20:] or x in second[:20]]
    shift = second[0].host_rx_monotonic_ns - first[-1].host_rx_monotonic_ns - 300_000_000
    cut = [RawPoseSample(x.seq, 2, x.host_rx_monotonic_ns - shift, x.device_ts_raw, x.values) if x in second[:20] else x for x in cut]
    out, _ = collect(cut)
    kinds = [x.kind if isinstance(x, Event) else x.connection_id for _, x in out]
    assert kinds == ["device_connected"] + [1] * 20 + ["device_disconnected", "device_connected"] + [2] * 20 + ["device_disconnected"]
    gone = next(t for t, x in out if isinstance(x, Event) and x.kind == "device_disconnected")
    assert gone - out[20][0] < 50e6, "a disconnect is not held back until the next sample"


def test_a_broken_recording_is_an_error_and_not_a_quiet_sensor():
    def items():
        yield connected()
        yield from generate(0.05)
        raise OSError("truncated")
    out, src = collect(items())
    assert isinstance(src.error, OSError)
    assert out[-1][1].kind == "device_disconnected"
