"""Build the portable zip that the Scoop manifest points at.

    python tools/package.py            # expects an existing release build
    python tools/package.py --build    # runs cargo build --release first

Produces dist/Aerowave-<version>-win-x64.zip laid out as

    Aerowave/
      aerowave.exe
      WebView2Loader.dll
      README.md
      LICENSE
      data/README.txt

`data` is what makes the copy portable: the app writes its settings and the
webview's cache there instead of into the user profile, and Scoop persists it
across updates. The zip's single top-level folder matches the manifest's
`extract_dir`.

Paste the sha256 this prints into the GitHub release notes and into the Scoop
manifest's `hash` field - they are what a manual downloader checks against, and
the zip's hash changes on every repack even when nothing in it does.
"""

import argparse
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
TAURI = ROOT / "src-tauri"
RELEASE = TAURI / "target" / "release"
DIST = ROOT / "dist"
APP_DIR_NAME = "Aerowave"

DATA_README = """\
Aerowave keeps its settings in this folder.

While this folder exists next to aerowave.exe, the app is portable: settings
live in aerowave.json here and the webview's cache lives in webview\\, so
nothing is written to your user profile. Delete this folder and the app falls
back to %APPDATA%\\com.aerowave.radio instead.

Installed with Scoop, this folder is persisted across updates.

One exception: turning on "Start with Windows" writes a registry entry under
HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run pointing at the exe. That
is the only thing the app puts outside its own folder, it is off by default,
and turning it back off removes it.
"""


def version() -> str:
    conf = json.loads((TAURI / "tauri.conf.json").read_text(encoding="utf-8"))
    return conf["version"]


def find_webview2_loader() -> pathlib.Path:
    """Locate the x64 DLL in the Windows build's locked WebView2 dependency."""
    metadata = subprocess.run(
        ["cargo", "metadata", "--format-version", "1", "--locked", "--offline",
         "--filter-platform", "x86_64-pc-windows-msvc"],
        cwd=TAURI, check=True, stdout=subprocess.PIPE, encoding="utf-8",
    )
    graph = json.loads(metadata.stdout)
    resolved = {node["id"] for node in graph["resolve"]["nodes"]}
    packages = [
        item for item in graph["packages"]
        if item["id"] in resolved and item["name"] == "webview2-com-sys"
    ]
    if len(packages) != 1 or packages[0]["source"] != "registry+https://github.com/rust-lang/crates.io-index":
        raise ValueError("Expected one locked crates.io webview2-com-sys dependency")

    # The dependency ships three architectures. Read the x64 source file
    # directly because Tauri and Cargo can place build output elsewhere.
    loader = pathlib.Path(packages[0]["manifest_path"]).parent / "x64" / "WebView2Loader.dll"
    if not loader.is_file():
        raise FileNotFoundError(f"Locked WebView2 x64 loader not found at {loader}")
    return loader


def sha256(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", action="store_true", help="run cargo build --release first")
    args = parser.parse_args()

    if args.build:
        subprocess.run(["cargo", "build", "--release"], cwd=TAURI, check=True)

    exe = RELEASE / "aerowave.exe"
    if not exe.is_file():
        sys.exit(f"{exe} is missing - run with --build, or build it yourself first")

    ver = version()
    loader = find_webview2_loader()
    staging = DIST / APP_DIR_NAME
    zip_path = DIST / f"{APP_DIR_NAME}-{ver}-win-x64.zip"
    DIST.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DIST) as temp:
        workspace = pathlib.Path(temp)
        package = workspace / APP_DIR_NAME
        (package / "data").mkdir(parents=True)
        shutil.copy2(exe, package / "aerowave.exe")
        shutil.copy2(loader, package / "WebView2Loader.dll")
        shutil.copy2(ROOT / "README.md", package / "README.md")
        shutil.copy2(ROOT / "LICENSE", package / "LICENSE")
        (package / "data" / "README.txt").write_text(DATA_README, encoding="utf-8")

        candidate = workspace / zip_path.name
        contents = []
        with zipfile.ZipFile(candidate, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
            for path in sorted(package.rglob("*")):
                if path.is_file():
                    name = path.relative_to(package)
                    zf.write(path, pathlib.Path(APP_DIR_NAME) / name)
                    contents.append((name.as_posix(), path.stat().st_size))
        with zipfile.ZipFile(candidate) as zf:
            damaged = zf.testzip()
            if damaged:
                raise zipfile.BadZipFile(f"ZIP CRC check failed: {damaged}")
        size = candidate.stat().st_size
        digest = sha256(candidate)

        # Keep any existing staging tree because it may contain a portable profile.
        if not staging.exists() and not staging.is_symlink():
            package.rename(staging)
        candidate.replace(zip_path)

    print(f"loader   : {loader}")
    print("ZIP contents")
    for name, member_size in contents:
        print(f"  {name:24} {member_size:>10,} bytes")
    print(f"zip      : {zip_path}")
    print(f"size     : {size:,} bytes")
    print(f"sha256   : {digest}")
    print(f"version  : {ver}")


if __name__ == "__main__":
    main()
