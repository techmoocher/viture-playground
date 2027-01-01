"""`headmusic bridge --source viture` with the SDK and the capture shim replaced by fakes: NO GLASSES, and not run on Windows.

The acquisition code itself (VitureSdkSource), the stamper, the server and the command are the real ones.
"""
import asyncio
import ctypes
import json
import re
import threading
import time

import pytest

ws_client = pytest.importorskip("websockets.asyncio.client", reason="optional: pip install -e .[bridge]")

from headmusic import cli  # noqa: E402
from headmusic.acquisition.capture_shim import KIND_POSE  # noqa: E402
from headmusic.acquisition.viture_sdk import SdkError  # noqa: E402
from headmusic.bridge.server import BridgeServer  # noqa: E402

ORIGIN = "http://localhost:5173"
IDENTIFIERS = ("SERIAL-HASH", "FW-9.9.9", "0x101D", "101D")
DEVICE_T0 = 5_000_000_000_000


class Glasses:
    """What is plugged in, and everything that was done with it."""

    def __init__(self):
        self.present, self.streaming, self.calls, self.rate = True, False, [], 200
        self.fail_open = 0
        self.seq, self.epoch, self.sent = 0, 0, 0

    def read(self):
        if not (self.streaming and self.present):
            return []
        now, out = time.perf_counter_ns(), []
        while self.epoch + self.sent * 10**9 // self.rate <= now:
            t = self.epoch + self.sent * 10**9 // self.rate
            out.append((KIND_POSE, self.seq, t, DEVICE_T0 + (t - self.epoch) // 10**6 * 10**6, 0, (0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0)))
            self.seq, self.sent = self.seq + 1, self.sent + 1
        return out


def fakes(glasses, supported=(0, 1, 2, 3)):
    class Sdk:
        def __init__(self, dll_dir): glasses.calls.append("load")
        def __getattr__(self, name):  # everything that returns nothing of interest
            def call(*a):
                glasses.calls.append(name)
                return 0
            return call
        def version(self): return "2.4.2"
        def is_product_id_valid(self, pid): return True
        def supports_frequency(self, pid, mode, index): return index in supported
        def frequency_table(self, pid): return {}
        def market_name(self, pid): return "VITURE Pro"
        def glasses_version(self, h): return "FW-9.9.9"
        def sn_hash(self, h):
            glasses.calls.append("sn_hash")
            return "SERIAL-HASH"
        def create(self, pid):
            glasses.calls.append("create")
            return 1
        def open_imu(self, h, mode, index):
            glasses.calls.append(("open_imu", mode, index))
            if glasses.fail_open:
                glasses.fail_open -= 1
                raise SdkError("open_imu", -3)
            glasses.epoch, glasses.sent, glasses.streaming = time.perf_counter_ns(), 0, True
        def close_imu(self, h, mode):
            glasses.calls.append("close_imu")
            glasses.streaming = False
            return 0

    class Shim:
        def __init__(self, path): pass
        def reset(self): glasses.seq = 0
        def read(self): return glasses.read()
        def stats(self): return {"total": glasses.seq, "overflow": 0, "high_water": 3, "count_only_pose": 0, "count_only_raw": 0, "ring_size": 64}
        def __getattr__(self, name): return lambda: 0
    return Sdk, Shim


class Bridge:
    """The real command in a thread, until `stop`. A test that fails before that is cleaned up by `no_real_glasses`."""
    running: list = []

    def __init__(self, monkeypatch, capsys, glasses, *args, config=(), **kw):
        sdk, shim = fakes(glasses, **kw)
        monkeypatch.setattr(cli, "_is_windows", lambda: True)
        monkeypatch.setattr("headmusic.acquisition.viture_sdk.VitureSdk", sdk)
        monkeypatch.setattr("headmusic.acquisition.capture_shim.CaptureShim", shim)
        monkeypatch.setattr("headmusic.acquisition.viture_source.find_viture_pids", lambda valid: [0x101D] if glasses.present else [])
        self.capsys, self.text, self.code = capsys, "", None
        real = BridgeServer.serve

        async def serve(server, stop, started):
            self.loop, self.stop_event = asyncio.get_running_loop(), stop
            await real(server, stop, started)
        monkeypatch.setattr(BridgeServer, "serve", serve)
        self.thread = threading.Thread(target=self._run, args=([*config, "bridge", "--source", "viture", "--port", "0", "--diagnostics", *args],), daemon=True)
        self.thread.start()
        self.running.append(self)
        self.wait(r"token \w+")
        self.port, self.token = re.search(r"port\s+(\d+)\ntoken (\w+)", self.text).groups()

    def _run(self, argv):
        self.code = cli.main(argv)

    def output(self):
        r = self.capsys.readouterr()
        self.text += r.out + r.err
        return self.text

    def wait(self, pattern, seconds=5):
        end = time.monotonic() + seconds
        while not re.search(pattern, self.output()):
            assert time.monotonic() < end, f"{pattern} not in {self.text}"
            time.sleep(0.01)

    def page(self, body):
        async def main():
            async with ws_client.connect(f"ws://127.0.0.1:{self.port}", origin=ORIGIN) as ws:
                await ws.send(json.dumps({"type": "hello", "version": 1, "token": self.token}))
                return await asyncio.wait_for(body(ws), 15)
        return asyncio.run(main())

    def stop(self):
        self.running.remove(self)
        self.loop.call_soon_threadsafe(self.stop_event.set)
        self.thread.join(10)
        assert not self.thread.is_alive()
        self.output()
        return self.code


async def until(ws, kind, log=None):
    while True:
        text = await ws.recv()
        if log is not None:
            log.append(text)
        d = json.loads(text)
        if d["type"] == "samples":
            await ws.send(json.dumps({"type": "ack", "n": len(d["rows"])}))
        if d["type"] == kind:
            return d


@pytest.fixture
def fast(tmp_path):
    p = tmp_path / "fast.toml"
    p.write_text("[acquisition]\nreconnect_poll_s = 0.1\n")
    return ["--config", str(p)]


def test_nothing_is_opened_before_a_page_connects_and_everything_is_closed_at_the_end(monkeypatch, capsys):
    g = Glasses()
    b = Bridge(monkeypatch, capsys, g)
    time.sleep(0.2)
    assert g.calls == ["load"], "the DLL is loaded, no device is touched"

    async def body(ws):
        start = await until(ws, "stream_start")
        rows, sent = [], []
        while len(rows) < 100:
            m = await until(ws, "samples")
            rows += m["rows"]
            sent += m["rx"]
        return start, rows, sent
    start, rows, rx = b.page(body)
    assert (start["requested_hz"], start["selected_hz"]) == (240, 240)
    assert start["sample_interval_ms"] == pytest.approx(1000 / 202.483)
    assert [r[0] for r in rows] == list(range(rows[0][0], rows[0][0] + len(rows)))
    for r, arrival in zip(rows, rx):
        assert 0 <= int(arrival) - int(r[2]) < 2_000_000, "production time: on the host clock, at most the timestamp resolution earlier"
        assert abs(time.perf_counter_ns() - int(arrival)) < 15e9
    assert ("open_imu", 1, 3) in g.calls, "pose mode, 240 Hz"
    assert b.stop() == 0
    assert g.calls[-5:-1] == ["close_imu", "stop", "shutdown", "destroy"] and g.calls[-1] == "set_log_hook"
    assert "0 lost in the capture ring" in b.text


def test_no_identifier_is_read_sent_or_printed(monkeypatch, capsys):
    g = Glasses()
    b = Bridge(monkeypatch, capsys, g)
    log = []

    async def body(ws):
        await until(ws, "samples", log)
        await until(ws, "status", log)
    b.page(body)
    b.stop()
    assert "sn_hash" not in g.calls, "the serial number hash is not even requested"
    for text in [*log, b.text]:
        assert not any(x in text for x in IDENTIFIERS), text
    assert json.loads(log[0])["source"] == "viture"


def test_unplug_and_replug_end_the_stream_and_start_a_new_one(monkeypatch, capsys, fast):
    g = Glasses()
    b = Bridge(monkeypatch, capsys, g, config=fast)

    async def body(ws):
        first = await until(ws, "stream_start")
        await until(ws, "samples")
        g.present = False
        end = await until(ws, "stream_end")
        g.present = True
        second = await until(ws, "stream_start")
        m = await until(ws, "samples")
        return first, end, second, m
    first, end, second, m = b.page(body)
    assert end["reason"] == "usb_device_removed"
    assert (first["connection"], second["connection"]) == (1, 2)
    assert int(m["rx"][0]) - int(m["rows"][0][2]) < 2_000_000, "the offset starts anew with the new device clock"
    b.stop()
    for line in ("connected, 240 Hz", "disconnected: usb_device_removed", "waiting for the glasses"):
        assert line in b.text


def test_an_sdk_error_is_shown_and_tried_again(monkeypatch, capsys, fast):
    g = Glasses()
    g.fail_open = 1
    b = Bridge(monkeypatch, capsys, g, config=fast)
    assert b.page(lambda ws: until(ws, "stream_start"))["connection"] == 2
    b.stop()
    assert "open_imu failed: -3 (USB_EXEC)" in b.text


def test_an_unsupported_rate_falls_back_as_in_g0_and_the_page_is_told(monkeypatch, capsys):
    b = Bridge(monkeypatch, capsys, Glasses(), "--freq", "240", supported=(0, 1, 2))
    start = b.page(lambda ws: until(ws, "stream_start"))
    assert (start["requested_hz"], start["selected_hz"]) == (240, 120)
    b.stop()


def test_closing_the_page_keeps_the_glasses_open_for_the_next_one(monkeypatch, capsys):
    g = Glasses()
    b = Bridge(monkeypatch, capsys, g)
    b.page(lambda ws: until(ws, "samples"))
    time.sleep(0.1)
    again = b.page(lambda ws: until(ws, "stream_start"))
    assert again["connection"] == 1 and g.calls.count("create") == 1
    b.stop()


@pytest.fixture(autouse=True)
def no_real_glasses(monkeypatch):
    """Also on a Windows PC with the SDK unpacked and glasses connected, nothing here may reach them."""
    def refused(*_):
        raise AssertionError("a unit test tried to load the real SDK or shim")
    for loader in ("CDLL", "WinDLL"):
        monkeypatch.setattr(ctypes, loader, refused, raising=False)
    yield
    for b in list(Bridge.running):
        b.stop()


def test_it_needs_windows_pose_mode_and_the_dlls(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(cli, "_is_windows", lambda: False)
    assert cli.main(["bridge", "--source", "viture"]) == 2
    assert "Windows" in capsys.readouterr().err
    monkeypatch.setattr(cli, "_is_windows", lambda: True)
    assert cli.main(["--sdk-dir", str(tmp_path), "bridge", "--source", "viture"]) == 2
    assert "setup_sdk.py" in capsys.readouterr().err
    raw = tmp_path / "raw.toml"
    raw.write_text('[imu]\nmode = "raw"\n')
    assert cli.main(["--config", str(raw), "bridge", "--source", "viture"]) == 2
    assert "pose mode" in capsys.readouterr().err


def test_options_for_the_glasses_are_refused_for_other_sources(capsys):
    for option in (["--freq", "120"], ["--pid", "0x101D"]):
        assert cli.main(["bridge", "--source", "synthetic", *option]) == 2
        assert "--source viture" in capsys.readouterr().err
