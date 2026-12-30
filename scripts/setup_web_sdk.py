"""Extract the VITURE Web SDK from the vendor zip into vendor/viture-web/ and record SHA-256 hashes.

The SDK is proprietary and is never committed. Place the official
`VITURE_XR_Glasses_SDK_for_Web.zip` (v2.4.2) in `sdk/` and run:

    python scripts/setup_web_sdk.py

Output:
    vendor/viture-web/glasses.js, glasses.wasm, glasses-api.js, README.md
    vendor/viture-web/MANIFEST.json   zip hash, file hashes, version named in the SDK README
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DEFAULT_ZIP = REPO / "sdk" / "VITURE_XR_Glasses_SDK_for_Web.zip"
DEST = REPO / "vendor" / "viture-web"
# Exact top-level names only, so no entry of the zip can choose where it is written.
REQUIRED = ("glasses.js", "glasses.wasm", "glasses-api.js")
FILES = (*REQUIRED, "README.md")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip", type=Path, default=DEFAULT_ZIP)
    ap.add_argument("--dest", type=Path, default=DEST)
    args = ap.parse_args(argv)
    if not args.zip.is_file():
        print(f"SDK zip not found: {args.zip}", file=sys.stderr)
        return 2
    with zipfile.ZipFile(args.zip) as zf:
        names = set(zf.namelist())
        missing = [n for n in REQUIRED if n not in names]
        if missing:
            print(f"{', '.join(missing)} not found in the zip; is this the Web SDK?", file=sys.stderr)
            return 3
        content = {n: zf.read(n) for n in FILES if n in names}
    version = re.search(rb"Web SDK (\d+\.\d+\.\d+)", content.get("README.md", b""))
    args.dest.mkdir(parents=True, exist_ok=True)
    for name, data in content.items():
        (args.dest / name).write_bytes(data)
    manifest = {
        "sdk_zip": args.zip.name,
        "sdk_zip_sha256": sha256_bytes(args.zip.read_bytes()),
        "sdk_readme_version": version.group(1).decode() if version else None,
        "files": {n: sha256_bytes(d) for n, d in sorted(content.items())},
    }
    (args.dest / "MANIFEST.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"extracted {len(content)} files, SDK README version {manifest['sdk_readme_version']}, into {args.dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
