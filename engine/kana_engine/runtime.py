import ctypes.util
import os
import shutil
import sys
from pathlib import Path

from .errors import EngineError


def resource_root():
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parents[2]


def executable_name(name):
    return f"{name}.exe" if sys.platform == "win32" else name


def libass_filenames():
    if sys.platform == "win32":
        return ("libass.dll", "ass.dll", "libass-9.dll")
    if sys.platform == "darwin":
        return ("libass.9.dylib",)
    return ("libass.so.9", "libass.so")


def local_native(name):
    if getattr(sys, "frozen", False):
        return None
    candidate = resource_root() / ".local" / "native" / name
    return str(candidate) if candidate.is_file() else None


def _first_existing(paths):
    for candidate in paths:
        if candidate and Path(candidate).is_file():
            return str(Path(candidate).resolve())
    return None


def executable(name):
    filename = executable_name(name)
    override = os.environ.get("KANA_" + name.upper())
    bundled = resource_root() / "native" / filename
    found = (
        override
        or (str(bundled) if bundled.is_file() else None)
        or local_native(filename)
        or local_native(name)
        or shutil.which(filename)
        or shutil.which(name)
    )
    if not found:
        raise EngineError("RUNTIME_MISSING", f"Missing {name}; set KANA_{name.upper()}")
    return str(Path(found).resolve())


def libass_path():
    names = libass_filenames()
    override = os.environ.get("KANA_LIBASS")
    bundled = [resource_root() / "native" / name for name in names]
    local = [local_native(name) for name in names]
    found = _first_existing([override, *[str(path) if path.is_file() else None for path in bundled], *local])
    if found:
        return found
    library = ctypes.util.find_library("ass")
    if library:
        return library
    if not getattr(sys, "frozen", False) and sys.platform == "darwin":
        return _first_existing(("/opt/homebrew/lib/libass.9.dylib", "/usr/local/lib/libass.9.dylib"))
    return None


def run(args, *, cwd=None, timeout=300):
    import subprocess
    try:
        result = subprocess.run(args, cwd=cwd, capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise EngineError("PROCESS_TIMEOUT", "Media process timed out") from exc
    if result.returncode:
        raise EngineError("MEDIA_FAILED", result.stderr.decode("utf-8", errors="replace")[-4000:])
    return result.stdout
