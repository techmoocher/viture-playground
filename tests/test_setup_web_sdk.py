"""scripts/setup_web_sdk.py, on made-up zips: the real SDK is never committed."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import zipfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "setup_web_sdk.py"
spec = importlib.util.spec_from_file_location("setup_web_sdk", SCRIPT)
setup_web_sdk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup_web_sdk)

FILES = {"glasses.js": "js", "glasses.wasm": "wasm", "glasses-api.js": "api", "README.md": "# Viture Glasses Web SDK 2.4.2\n"}


def run(tmp_path: Path, files: dict[str, str]) -> tuple[int, Path]:
    src, dest = tmp_path / "sdk.zip", tmp_path / "out" / "viture-web"
    with zipfile.ZipFile(src, "w") as zf:
        for name, text in files.items():
            zf.writestr(name, text)
    return setup_web_sdk.main(["--zip", str(src), "--dest", str(dest)]), dest


def test_extracts_the_runtime_files_with_hashes(tmp_path):
    code, dest = run(tmp_path, {**FILES, "demo/index.html": "x", "../evil.js": "x"})
    assert code == 0
    assert sorted(p.name for p in dest.iterdir()) == ["MANIFEST.json", "README.md", "glasses-api.js", "glasses.js", "glasses.wasm"]
    assert sorted(p.name for p in tmp_path.rglob("*") if p.is_file() and p.parent != dest) == ["sdk.zip"]
    manifest = json.loads((dest / "MANIFEST.json").read_text())
    assert manifest["sdk_readme_version"] == "2.4.2"
    assert manifest["files"]["glasses.js"] == hashlib.sha256(b"js").hexdigest()


@pytest.mark.parametrize("missing", ["glasses.js", "glasses.wasm", "glasses-api.js"])
def test_refuses_another_zip(tmp_path, missing):
    code, dest = run(tmp_path, {k: v for k, v in FILES.items() if k != missing})
    assert code == 3
    assert not dest.exists()


def test_missing_zip(tmp_path):
    assert setup_web_sdk.main(["--zip", str(tmp_path / "none.zip")]) == 2
