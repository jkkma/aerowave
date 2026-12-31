"""Shared validation helpers for Windows release artifacts."""

import ctypes
import hashlib
import pathlib
import struct
import subprocess
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
import package as portable_package

MEMBERS = {
    "Aerowave/aerowave.exe", "Aerowave/WebView2Loader.dll",
    "Aerowave/README.md", "Aerowave/LICENSE", "Aerowave/data/README.txt",
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def assert_fresh(paths):
    occupied = [str(path) for path in paths if path.exists() or path.is_symlink()]
    if occupied:
        raise ValueError("Refusing to replace retained output: " + ", ".join(occupied))


def validate_pe(data, *, dll):
    if len(data) < 64 or data[:2] != b"MZ":
        raise ValueError("Expected a Windows PE binary")
    offset = struct.unpack_from("<I", data, 60)[0]
    if offset + 24 > len(data) or data[offset:offset + 4] != b"PE\0\0":
        raise ValueError("Missing PE header")
    machine = struct.unpack_from("<H", data, offset + 4)[0]
    characteristics = struct.unpack_from("<H", data, offset + 22)[0]
    if machine != 0x8664 or bool(characteristics & 0x2000) != dll:
        raise ValueError("Expected the Windows x64 " + ("DLL" if dll else "executable"))


def fixed_versions(data):
    values = struct.unpack("<13I", data)
    if values[0] != 0xFEEF04BD:
        raise ValueError("Invalid Windows version resource")
    return [tuple((values[i] >> 16, values[i] & 0xFFFF,
                   values[i + 1] >> 16, values[i + 1] & 0xFFFF)) for i in (2, 4)]


def binary_versions(path):
    from ctypes import wintypes
    api = ctypes.WinDLL("version", use_last_error=True)
    api.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
    api.GetFileVersionInfoSizeW.restype = wintypes.DWORD
    api.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    api.GetFileVersionInfoW.restype = wintypes.BOOL
    api.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR,
                                 ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)]
    api.VerQueryValueW.restype = wintypes.BOOL
    unused = wintypes.DWORD()
    size = api.GetFileVersionInfoSizeW(str(path), ctypes.byref(unused))
    if not size:
        raise ValueError("The executable has no readable Windows version resource")
    data = ctypes.create_string_buffer(size)
    if not api.GetFileVersionInfoW(str(path), 0, size, data):
        raise ctypes.WinError(ctypes.get_last_error())
    pointer, length = ctypes.c_void_p(), wintypes.UINT()
    if not api.VerQueryValueW(data, "\\", ctypes.byref(pointer), ctypes.byref(length)) or length.value < 52:
        raise ValueError("Missing fixed file/product version")
    return fixed_versions(ctypes.string_at(pointer, 52))


def validate_archive(archive, expected):
    with zipfile.ZipFile(archive) as package:
        names = package.namelist()
        if len(names) != len(set(names)) or set(names) != MEMBERS:
            raise ValueError("ZIP must contain exactly the executable, loader, README, licence and portable data README")
        damaged = package.testzip()
        if damaged:
            raise ValueError(f"ZIP CRC check failed: {damaged}")
        contents = {name: package.read(name) for name in names}
    if any(not content for content in contents.values()):
        raise ValueError("ZIP contains an empty required file")
    validate_pe(contents["Aerowave/aerowave.exe"], dll=False)
    validate_pe(contents["Aerowave/WebView2Loader.dll"], dll=True)
    for name, original in expected.items():
        if contents[name] != original:
            raise ValueError(f"Packaged file differs from the validated build/source: {name}")
    return {name: sha256(contents[name]) for name in sorted(contents)}


def run(*command):
    return subprocess.run(command, cwd=ROOT, check=True, capture_output=True,
                          text=True, encoding="utf-8", stdin=subprocess.DEVNULL).stdout
