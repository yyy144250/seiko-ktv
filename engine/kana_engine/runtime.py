import ctypes.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

from .errors import EngineError


def resource_root():
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parents[2]


def local_native(name):
    if getattr(sys, "frozen", False):
        return None
    candidate = resource_root() / ".local" / "native" / name
    return str(candidate) if candidate.is_file() else None


def executable(name):
    override = os.environ.get("KANA_" + name.upper())
    bundled = resource_root() / "native" / name
    found = override or (str(bundled) if bundled.is_file() else None) or local_native(name) or shutil.which(name)
    if not found:
        raise EngineError("RUNTIME_MISSING", f"Missing {name}; set KANA_{name.upper()}")
    return str(Path(found).resolve())


def libass_path():
    bundled = resource_root() / "native" / "libass.9.dylib"
    found = os.environ.get("KANA_LIBASS") or (str(bundled) if bundled.exists() else None) or local_native("libass.9.dylib") or ctypes.util.find_library("ass")
    if not found and not getattr(sys, "frozen", False):
        for candidate in ("/opt/homebrew/lib/libass.9.dylib", "/usr/local/lib/libass.9.dylib"):
            if Path(candidate).is_file(): return candidate
    return found


def run(args, *, cwd=None, timeout=300):
    try:
        result = subprocess.run(args, cwd=cwd, capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise EngineError("PROCESS_TIMEOUT", "Media process timed out") from exc
    if result.returncode:
        raise EngineError("MEDIA_FAILED", result.stderr.decode("utf-8", errors="replace")[-4000:])
    return result.stdout
