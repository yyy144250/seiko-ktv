"""Download relocatable FFmpeg and bundle libass into `.local/native/`.

命令：`python scripts/prepare_native.py [--output DIR] [--force]`

调用方：GitHub Actions 发布流水线，以及需要准备本地原生工具的开发者。
Electron 运行时不调用本脚本；它只消费 `.local/native/` 或打包后的
`seiko-worker/_internal/native/`。

输入：当前操作系统。macOS 需要 Apple Silicon 和已安装的 Homebrew `libass`；
Windows 需要 x64，以及 MSYS2 UCRT64/MINGW64 的 `libass` DLL。
输出：目标目录中的 ffmpeg、ffprobe、libass 及其非系统依赖库。
默认目录是仓库 `.local/native/`。`--force` 会覆盖已有文件。

网络：需要。macOS 从 Martin Riedl 下载钉死版本的 ffmpeg/ffprobe；
Windows 从 BtbN 的 dated autobuild 下载。下载后必须核对 SHA-256，
不匹配就失败，避免把被替换的压缩包打进安装包。

为什么不能直接用 Homebrew / MSYS2 的 ffmpeg：
Homebrew 的 ffmpeg 依赖 `/opt/homebrew/...`，换一台没装 Homebrew 的 Mac
会找不到库，`audit_bundle.py` 也会拒绝这种路径。因此 ffmpeg/ffprobe
使用可重定位构建；libass 则把 Homebrew/MSYS2 的动态库复制出来，
并把安装名改成 `@loader_path/...`，让库只在自己旁边找依赖。

Windows 的 libass 来自 MSYS2，文件名通常是 `libass-9.dll`。本脚本会再复制
一份 `libass.dll`，这样 Electron 开发态按 `libass.dll` 查找时也能命中。
ctypes 加载时还需要同目录的依赖 DLL，所以这里会顺着 PE 导入表把依赖一并拷走。

Python 语法（本文件首次说明）：
- `zipfile.ZipFile`：读取 zip 压缩包，类似 Node 里解压 zip。
- `urllib.request.urlopen`：按 URL 下载文件，不额外依赖 requests。
- `hashlib` 已在 `build_metadata.sha256` 里封装，这里直接复用。
"""
from __future__ import annotations

import argparse
import ctypes
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from build_metadata import ROOT, sha256

NATIVE_DIR = ROOT / ".local" / "native"
MAC_FFMPEG = {
    "ffmpeg": (
        "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
        "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1",
    ),
    "ffprobe": (
        "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip",
        "6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd",
    ),
}
WINDOWS_FFMPEG = (
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-21-12-44/ffmpeg-n9.1-55-g7b14643730-win64-gpl-9.1.zip",
    "e67f89693c29e418e93a29d7416fbffedddf39192edb3c7550109ef4972c97f7",
)
SYSTEM_PREFIXES = ("/usr/lib/", "/System/", "/Library/Apple/")
BUILD_MACHINE_PREFIXES = ("/opt/", "/Users/", "/usr/local/")


def download(url, destination, expected_sha256):
    """下载文件并核对 SHA-256。

    输入：url，destination 目标路径，expected_sha256 期望摘要。
    输出：destination。
    失败：摘要不符时抛 `ValueError`。
    """
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "seiko-ktv-prepare-native"})
    with urllib.request.urlopen(request) as response, destination.open("wb") as stream:
        shutil.copyfileobj(response, stream)
    actual = sha256(destination)
    if actual != expected_sha256:
        destination.unlink(missing_ok=True)
        raise ValueError(f"Checksum mismatch for {url}: {actual}")
    return destination


def extract_zip(archive, destination):
    """把 zip 解压到目标目录，并拒绝跳出目录的路径。

    输入：archive zip 路径，destination 目录。
    输出：destination。
    失败：成员路径包含 `..` 或绝对路径时抛 `ValueError`。
    """
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as bundle:
        for info in bundle.infolist():
            target = (destination / info.filename).resolve()
            if not str(target).startswith(str(destination.resolve()) + os.sep) and target != destination.resolve():
                raise ValueError(f"Refusing zip path: {info.filename}")
        bundle.extractall(destination)
    return destination


def find_extracted(root, filename):
    """在解压目录里查找唯一的目标文件名。

    输入：root 解压根目录，filename 如 `ffmpeg` 或 `ffmpeg.exe`。
    输出：找到的 `Path`。
    失败：找不到或找到多个时抛 `ValueError`。
    """
    matches = [path for path in Path(root).rglob(filename) if path.is_file()]
    if len(matches) != 1:
        raise ValueError(f"Expected one {filename} in {root}, found {len(matches)}")
    return matches[0]


def make_executable(path):
    """给 Unix 可执行文件加上执行权限。Windows 上无操作。"""
    if sys.platform != "win32":
        path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def run_checked(args):
    """运行命令，失败时把 stderr 一并抛出。"""
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args)} failed: {result.stderr.strip() or result.stdout.strip()}")
    return result.stdout


def verify_ffmpeg(ffmpeg):
    """确认 ffmpeg 能跑，并且带 libass 字幕滤镜和 libx264。

    输入：ffmpeg 可执行文件路径。
    输出：无。
    失败：缺滤镜或编码器时抛 `RuntimeError`。
    """
    filters = run_checked([str(ffmpeg), "-hide_banner", "-filters"])
    encoders = run_checked([str(ffmpeg), "-hide_banner", "-encoders"])
    if " ass " not in filters and "ass               " not in filters:
        raise RuntimeError(f"{ffmpeg} is missing the libass filter")
    if "libx264" not in encoders:
        raise RuntimeError(f"{ffmpeg} is missing libx264")


def is_system_macho(name):
    """判断 Mach-O 依赖是否属于 macOS 系统库。"""
    return name.startswith(SYSTEM_PREFIXES)


def macho_dependencies(path):
    """读取 `otool -L` 列出的动态库依赖，不含文件自身。"""
    listing = run_checked(["otool", "-L", str(path)])
    names = []
    for line in listing.splitlines()[1:]:
        name = line.strip().split(" (", 1)[0]
        if name:
            names.append(name)
    return names


def macho_rpaths(path):
    """读取 Mach-O 的 LC_RPATH 列表。"""
    listing = run_checked(["otool", "-l", str(path)])
    lines = listing.splitlines()
    rpaths = []
    for index, line in enumerate(lines):
        if line.strip() == "cmd LC_RPATH":
            rpaths.append(lines[index + 2].strip().split(" (")[0].replace("path ", "", 1))
    return rpaths


def resolve_macho_dependency(name, loader):
    """把 otool 里的依赖名解析成构建机上的真实文件。

    输入：name 为依赖字符串，loader 为引用它的 Mach-O 文件。
    输出：存在的 `Path`；系统库返回 `None`。
    失败：非系统依赖找不到文件时抛 `FileNotFoundError`。
    """
    if is_system_macho(name):
        return None
    if name.startswith("/"):
        path = Path(name)
        if path.is_file():
            return path.resolve()
        raise FileNotFoundError(name)
    if name.startswith("@loader_path/"):
        path = (Path(loader).parent / name.split("/", 1)[1]).resolve()
        if path.is_file():
            return path
        raise FileNotFoundError(name)
    if name.startswith("@rpath/"):
        relative = name.split("/", 1)[1]
        candidates = [Path(loader).parent / relative]
        for rpath in macho_rpaths(loader):
            if rpath.startswith("@loader_path"):
                suffix = rpath.split("/", 1)[1] if "/" in rpath else ""
                candidates.append((Path(loader).parent / suffix / relative).resolve())
            else:
                candidates.append(Path(rpath) / relative)
        for candidate in candidates:
            if candidate.is_file():
                return candidate.resolve()
        raise FileNotFoundError(name)
    raise FileNotFoundError(name)


def copy_writable(source, destination):
    """复制文件并保证当前用户可写，便于随后改安装名。"""
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    destination.chmod(destination.stat().st_mode | stat.S_IWUSR)
    return destination


def rewrite_macos_library(path, dependency_names):
    """把一份已复制的 dylib 改成只从同目录加载依赖，并做 ad-hoc 签名。

    输入：path 为输出目录中的 dylib；dependency_names 为原始 `otool -L` 依赖。
    输出：无。
    失败：`install_name_tool` 或 `codesign` 失败时抛错。
    """
    # Keep the original signature slot through install_name_tool. Stripping
    # it first leaves a gap in __LINKEDIT on Homebrew graphite2 (Xcode 16).
    # The final codesign --force below replaces the invalidated signature.
    run_checked(["install_name_tool", "-id", f"@loader_path/{path.name}", str(path)])
    for name in dependency_names:
        if is_system_macho(name):
            continue
        run_checked(["install_name_tool", "-change", name, f"@loader_path/{Path(name).name}", str(path)])
    for rpath in macho_rpaths(path):
        if any(prefix in rpath for prefix in BUILD_MACHINE_PREFIXES) or rpath.startswith("/"):
            run_checked(["install_name_tool", "-delete_rpath", rpath, str(path)])
    if "@loader_path" not in macho_rpaths(path):
        run_checked(["install_name_tool", "-add_rpath", "@loader_path", str(path)])
    run_checked(["codesign", "--force", "--sign", "-", str(path)])


def find_macos_libass():
    """查找 Homebrew 安装的 libass.9.dylib。"""
    candidates = [
        Path("/opt/homebrew/opt/libass/lib/libass.9.dylib"),
        Path("/usr/local/opt/libass/lib/libass.9.dylib"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise SystemExit("Homebrew libass not found; run: brew install libass")


def bundle_macos_libass(output):
    """递归复制 libass 及其非系统依赖，并改写成可搬迁安装名。

    Homebrew 里常见 `libgraphite2.3.dylib -> libgraphite2.3.2.1.dylib` 这种符号链接。
    复制时必须保留依赖方写的文件名，否则改完安装名后会去找一个不存在的短名字。
    """
    pending = [(find_macos_libass(), "libass.9.dylib")]
    copied = {}
    originals = {}
    while pending:
        source, dest_name = pending.pop()
        destination = output / dest_name
        if dest_name in copied:
            continue
        copy_writable(source, destination)
        copied[dest_name] = destination
        originals[dest_name] = macho_dependencies(source)
        for name in originals[dest_name]:
            resolved = resolve_macho_dependency(name, source)
            if resolved is not None:
                pending.append((resolved, Path(name).name))
    for name, path in copied.items():
        rewrite_macos_library(path, originals[name])
        leftover = [dep for dep in macho_dependencies(path) if dep.startswith(BUILD_MACHINE_PREFIXES)]
        leftover += [rpath for rpath in macho_rpaths(path) if any(prefix in rpath for prefix in BUILD_MACHINE_PREFIXES)]
        if leftover:
            raise RuntimeError(f"{path.name} still references the build machine: {leftover}")
        missing = [dep.split("/", 1)[1] for dep in macho_dependencies(path) if dep.startswith("@loader_path/") and not (output / dep.split("/", 1)[1]).is_file()]
        if missing:
            raise RuntimeError(f"{path.name} depends on missing bundled libraries: {missing}")
    return copied


def prepare_macos(output, force):
    """准备 Apple Silicon 的 ffmpeg、ffprobe 和可搬迁 libass。"""
    if sys.platform != "darwin":
        raise SystemExit("macOS native tools must be prepared on macOS")
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="seiko-native-") as tmp:
        tmp = Path(tmp)
        for name, (url, digest) in MAC_FFMPEG.items():
            target = output / name
            if target.is_file() and not force:
                continue
            archive = download(url, tmp / f"{name}.zip", digest)
            extract_zip(archive, tmp / name)
            binary = find_extracted(tmp / name, name)
            copy_writable(binary, target)
            make_executable(target)
            run_checked(["codesign", "--force", "--sign", "-", str(target)])
    if force or not (output / "libass.9.dylib").is_file():
        for leftover in output.glob("*.dylib"):
            leftover.unlink()
        bundle_macos_libass(output)
    verify_ffmpeg(output / "ffmpeg")
    if not (output / "libass.9.dylib").is_file():
        raise SystemExit("libass.9.dylib missing after native preparation")
    ctypes.CDLL(str(output / "libass.9.dylib"))
    return output


def pe_imports(path):
    """读取 PE 文件导入表里的 DLL 文件名。

    输入：path，Windows `.dll` 或 `.exe`。
    输出：小写 DLL 名列表。
    失败：不是 PE 文件时抛 `ValueError`。

    PE 是 Windows 可执行文件格式。导入表记录「运行时还要加载哪些 DLL」。
    这里只解析文件名，不加载这些库。
    """
    data = Path(path).read_bytes()
    if data[:2] != b"MZ":
        raise ValueError(f"Not a PE file: {path}")
    pe_offset = int.from_bytes(data[0x3C:0x40], "little")
    if data[pe_offset:pe_offset + 4] != b"PE\0\0":
        raise ValueError(f"Missing PE header: {path}")
    coff = pe_offset + 4
    section_count = int.from_bytes(data[coff + 2:coff + 4], "little")
    optional_size = int.from_bytes(data[coff + 16:coff + 18], "little")
    optional = coff + 20
    magic = int.from_bytes(data[optional:optional + 2], "little")
    if magic == 0x20B:
        directory_offset = optional + 112
    elif magic == 0x10B:
        directory_offset = optional + 96
    else:
        raise ValueError(f"Unsupported PE optional header: {path}")
    sections = []
    section_table = optional + optional_size
    for index in range(section_count):
        entry = section_table + index * 40
        virtual_size = int.from_bytes(data[entry + 8:entry + 12], "little")
        virtual_address = int.from_bytes(data[entry + 12:entry + 16], "little")
        raw_size = int.from_bytes(data[entry + 16:entry + 20], "little")
        raw_pointer = int.from_bytes(data[entry + 20:entry + 24], "little")
        sections.append((virtual_address, max(virtual_size, raw_size), raw_pointer))

    def rva_to_offset(rva):
        for virtual_address, size, raw_pointer in sections:
            if virtual_address <= rva < virtual_address + size:
                return raw_pointer + (rva - virtual_address)
        raise ValueError(f"Unmapped RVA {rva:#x} in {path}")

    def read_cstring(offset):
        end = data.index(b"\0", offset)
        return data[offset:end].decode("ascii", errors="replace")

    names = []
    # DataDirectory[1] 是普通导入表，[13] 是延迟加载导入表。
    for directory_index, stride, name_field in ((1, 20, 12), (13, 32, 4)):
        entry = directory_offset + directory_index * 8
        rva = int.from_bytes(data[entry:entry + 4], "little")
        size = int.from_bytes(data[entry + 4:entry + 8], "little")
        if not rva or not size:
            continue
        cursor = rva_to_offset(rva)
        while True:
            descriptor = data[cursor:cursor + stride]
            if descriptor == b"\0" * stride:
                break
            name_rva = int.from_bytes(descriptor[name_field:name_field + 4], "little")
            if name_rva:
                names.append(read_cstring(rva_to_offset(name_rva)).lower())
            cursor += stride
    return names


def windows_native_path(value):
    """把 Git Bash 的 `/d/a/...` 路径转成 Windows 的 `D:\\a\\...`。

    输入：value，可能是 Windows 路径或 Git Bash 路径。
    输出：尽量可被 Windows Python 打开的路径字符串。
    失败：无。无法识别时原样返回。
    """
    text = str(value).strip().strip('"')
    if len(text) >= 3 and text[0] == "/" and text[2] == "/" and text[1].isalpha():
        return text[1].upper() + ":" + text[2:].replace("/", "\\")
    return text


def windows_path_entries(path_value):
    """拆分 PATH。Git Bash 用 `:`，Windows Python 默认的 `os.pathsep` 是 `;`。"""
    entries = []
    for chunk in str(path_value or "").replace(";", ":").split(":"):
        # `C:\foo` 被上面按 `:` 拆开后，盘符会单独成一段，需要拼回去。
        if len(chunk) == 1 and chunk.isalpha() and entries and entries[-1] == "":
            entries[-1] = chunk
            continue
        if len(chunk) == 1 and chunk.isalpha():
            entries.append(chunk)
            continue
        if entries and len(entries[-1]) == 1 and entries[-1].isalpha() and chunk.startswith(("\\", "/")):
            entries[-1] = entries[-1] + ":" + chunk
            continue
        if chunk:
            entries.append(chunk)
    return [windows_native_path(item) for item in entries if item]


def msys2_bin_directories(prefix):
    """根据 MSYS2 根目录或 bin 目录，列出可能放 libass DLL 的路径。"""
    root = Path(windows_native_path(prefix))
    return [
        root / "bin",
        root,
        root / "ucrt64" / "bin",
        root / "mingw64" / "bin",
        root / "clang64" / "bin",
    ]


def find_windows_libass():
    """在 MSYS2 或 PATH 中查找 Windows libass DLL 所在目录。

    GitHub Actions 的 `setup-msys2` 默认把 MSYS2 装到 runner 临时目录，
    不是 `C:\\msys64`。默认 `path-type: minimal` 也不会把 `ucrt64\\bin`
    加进后续 bash 步骤的 PATH。因此这里要同时查环境变量、常见安装位置
    和 runner 临时目录。
    """
    names = ("libass-9.dll", "libass.dll", "ass.dll")
    directories = []
    for key in ("KANA_MSYS2_PREFIX", "MSYS2_PREFIX", "MSYS2_LOCATION"):
        prefix = os.environ.get(key)
        if prefix:
            directories.extend(msys2_bin_directories(prefix))
    for prefix in (r"C:\msys64", r"D:\msys64"):
        directories.extend(msys2_bin_directories(prefix))
    for temp in (os.environ.get("RUNNER_TEMP"), os.environ.get("TEMP"), r"D:\a\_temp"):
        if not temp:
            continue
        temp_root = Path(windows_native_path(temp))
        directories.extend(msys2_bin_directories(temp_root / "msys64"))
        if temp_root.is_dir():
            directories.extend(path.parent for path in temp_root.glob("setup-msys2-*/msys64/ucrt64/bin"))
            directories.extend(path.parent for path in temp_root.glob("**/ucrt64/bin/libass-9.dll"))
    directories += [Path(item) for item in windows_path_entries(os.environ.get("PATH", ""))]
    seen = set()
    searched = []
    for directory in directories:
        key = str(directory).lower()
        if key in seen:
            continue
        seen.add(key)
        searched.append(str(directory))
        for name in names:
            candidate = directory / name
            if candidate.is_file():
                return directory, candidate
    raise SystemExit(
        "Windows libass DLL not found; install MSYS2 package mingw-w64-ucrt-x86_64-libass. "
        "Searched: " + "; ".join(searched[:12])
    )


def bundle_windows_libass(output):
    """复制 libass 及其同目录依赖 DLL，并额外写出 libass.dll。"""
    directory, library = find_windows_libass()
    pending = [library.name.lower()]
    copied = set()
    while pending:
        name = pending.pop()
        if name in copied:
            continue
        source = directory / name
        if not source.is_file():
            continue
        copy_writable(source, output / source.name)
        copied.add(name)
        pending.extend(pe_imports(source))
    preferred = output / "libass.dll"
    if not preferred.is_file():
        source = output / library.name
        if not source.is_file():
            raise SystemExit("Failed to copy Windows libass")
        copy_writable(source, preferred)
    return copied


def prepare_windows(output, force):
    """准备 Windows x64 的 ffmpeg.exe、ffprobe.exe 和 libass DLL。"""
    if sys.platform != "win32":
        raise SystemExit("Windows native tools must be prepared on Windows")
    output.mkdir(parents=True, exist_ok=True)
    ffmpeg = output / "ffmpeg.exe"
    ffprobe = output / "ffprobe.exe"
    if force or not ffmpeg.is_file() or not ffprobe.is_file():
        with tempfile.TemporaryDirectory(prefix="seiko-native-") as tmp:
            tmp = Path(tmp)
            archive = download(WINDOWS_FFMPEG[0], tmp / "ffmpeg.zip", WINDOWS_FFMPEG[1])
            extract_zip(archive, tmp / "ffmpeg")
            copy_writable(find_extracted(tmp / "ffmpeg", "ffmpeg.exe"), ffmpeg)
            copy_writable(find_extracted(tmp / "ffmpeg", "ffprobe.exe"), ffprobe)
    if force or not any((output / name).is_file() for name in ("libass.dll", "libass-9.dll", "ass.dll")):
        for leftover in output.glob("*.dll"):
            leftover.unlink()
        bundle_windows_libass(output)
    verify_ffmpeg(ffmpeg)
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=NATIVE_DIR)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    output = args.output.resolve()
    if sys.platform == "darwin":
        prepare_macos(output, args.force)
    elif sys.platform == "win32":
        prepare_windows(output, args.force)
    else:
        raise SystemExit(f"Unsupported native preparation platform: {sys.platform}")
    print(output)


if __name__ == "__main__":
    main()
