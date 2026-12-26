"""定位 ffmpeg / ffprobe / libass 等原生运行时，并同步执行外部进程。

Electron 开发态由 `python-runner.mjs` 启动 `scripts/*.py`，打包后由
`seiko-worker` 走 `scripts/desktop_worker.py`。这些脚本以及
`kana_engine.media` / `kana_engine.ass` / `kana_engine.cli` 都通过本模块
查找可执行文件和动态库。`scripts/build_engine.py` 打包时也会调用
`resource_root`、`executable`、`libass_path`。

给 Go/Node 读者的概念：
- `from pathlib import Path`：`pathlib.Path` 是面向对象的路径类型，
  `/` 运算符拼接路径（类似 Node 的 `path.join`），`.is_file()` 判断是否为文件。
- `from .errors import EngineError`：开头的 `.` 表示相对导入，从当前包
  `kana_engine` 引入，类似 Node 的 `require('./errors')`。
- `getattr(sys, "frozen", False)`：读取属性，若不存在则返回默认值 False。
  PyInstaller 打包后会设置 `sys.frozen`。
- `f"{name}.exe"` 是 f-string，花括号内表达式会插入字符串。
- `*, cwd=None` 里的 `*` 表示后面的参数只能按关键字传入，例如
  `run(args, cwd=tmp)`，不能写成 `run(args, tmp)`。
- `raise EngineError(...) from exc`：抛出新异常，并保留原始异常链。
"""

import ctypes.util
import os
import shutil
import sys
from pathlib import Path

from .errors import EngineError


def resource_root():
    """返回引擎资源根目录（仓库根，或 PyInstaller 解包目录）。

    输入：无。读取 `sys.frozen` 与当前文件位置。
    输出：`pathlib.Path`。打包后为 `sys._MEIPASS`；开发态为
    `engine/kana_engine/runtime.py` 向上两级，即仓库根。
    失败：本函数不抛业务错误；路径不存在时由后续读取方失败。
    """
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parents[2]


def executable_name(name):
    """按当前平台给可执行文件补上扩展名。

    输入：name，不含扩展名的逻辑名，例如 `"ffmpeg"`。
    输出：Windows（`sys.platform == "win32"`）返回 `"ffmpeg.exe"`，
    其余平台返回原名。
    失败：无。
    """
    return f"{name}.exe" if sys.platform == "win32" else name


def libass_filenames():
    """返回当前平台可能出现的 libass 动态库文件名，按优先顺序。

    输入：无。读取 `sys.platform`。
    输出：文件名元组。Windows 尝试 `libass.dll` / `ass.dll` /
    `libass-9.dll`；macOS 为 `libass.9.dylib`；其余为
    `libass.so.9` / `libass.so`。
    失败：无。
    """
    if sys.platform == "win32":
        return ("libass.dll", "ass.dll", "libass-9.dll")
    if sys.platform == "darwin":
        return ("libass.9.dylib",)
    return ("libass.so.9", "libass.so")


def local_native(name):
    """在开发态查找仓库 `.local/native/` 下的本地原生文件。

    输入：name，文件名，例如 `"ffmpeg"` 或 `"libass.9.dylib"`。
    输出：文件存在时返回绝对路径字符串；打包态或文件不存在时返回 `None`。
    失败：无。
    """
    if getattr(sys, "frozen", False):
        return None
    candidate = resource_root() / ".local" / "native" / name
    return str(candidate) if candidate.is_file() else None


def _first_existing(paths):
    """返回候选路径中第一个真实存在的文件的绝对路径。

    输入：paths，可含 `None` 或路径字符串的可迭代对象。
    输出：解析后的绝对路径字符串；全部缺失时返回 `None`。
    失败：无。以下划线开头表示模块内部辅助函数。
    """
    for candidate in paths:
        if candidate and Path(candidate).is_file():
            return str(Path(candidate).resolve())
    return None


def executable(name):
    """解析 ffmpeg / ffprobe 等可执行文件的绝对路径。

    查找顺序：环境变量 `KANA_<NAME>`（例如 `KANA_FFMPEG`）→ 资源根
    `native/` → `.local/native/` → `.local/bin/` → `PATH`。

    输入：name，逻辑名 `"ffmpeg"` 或 `"ffprobe"`。
    输出：解析后的绝对路径字符串。
    失败：全部找不到时抛 `EngineError("RUNTIME_MISSING", ...)`。
    """
    filename = executable_name(name)
    override = os.environ.get("KANA_" + name.upper())
    bundled = resource_root() / "native" / filename
    found = override or (str(bundled) if bundled.is_file() else None)
    if not found and not getattr(sys, "frozen", False):
        # Direct script calls and already running development windows may not
        # have inherited the Node launcher's PATH. Resolve each tool separately.
        for directory in ("native", "bin"):
            local = resource_root() / ".local" / directory
            found = shutil.which(filename, path=str(local)) or shutil.which(name, path=str(local))
            if found:
                break
    if not found:
        found = shutil.which(filename) or shutil.which(name)
    if not found:
        raise EngineError("RUNTIME_MISSING", f"Missing {name}; set KANA_{name.upper()}")
    return str(Path(found).resolve())


def libass_path():
    """解析 libass 动态库路径，供 `AssRenderer` 用 ctypes 加载。

    查找顺序：`KANA_LIBASS` → 资源根 `native/` → `.local/native/` →
    `ctypes.util.find_library("ass")` → 开发态 macOS 的 Homebrew /
    `/usr/local` 常见路径。

    输入：无。
    输出：库路径字符串；找不到时返回 `None`（由调用方决定是否报错）。
    失败：本函数不抛异常。`AssRenderer` 在返回 `None` 时抛
    `RUNTIME_MISSING`。
    """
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
    """同步运行外部命令并返回 stdout 字节。

    输入：
    - args：参数列表，第一项通常是 `executable("ffmpeg")` 等绝对路径。
    - cwd：工作目录；导出时会切到临时目录，以便相对路径找到
      `subtitles.ass` 和 `fonts/`。
    - timeout：超时秒数，默认 300。
    输出：进程 stdout 的 `bytes`。
    失败：超时抛 `EngineError("PROCESS_TIMEOUT", ...)`；非零退出码抛
    `EngineError("MEDIA_FAILED", stderr 末尾最多 4000 字符)`。
    """
    import subprocess
    try:
        result = subprocess.run(args, cwd=cwd, capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise EngineError("PROCESS_TIMEOUT", "Media process timed out") from exc
    if result.returncode:
        raise EngineError("MEDIA_FAILED", result.stderr.decode("utf-8", errors="replace")[-4000:])
    return result.stdout
