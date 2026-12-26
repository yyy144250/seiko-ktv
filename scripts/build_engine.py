"""Local development bundle. Not a signed/notarized public distribution.

命令：
- `python scripts/build_engine.py`：打开发用 CLI 引擎 `dist/kana-engine/`（入口 `engine_entry.py`）。
- `python scripts/build_engine.py --desktop`：打桌面 worker `dist/seiko-worker/`（入口 `desktop_worker.py`）。

调用方：打包流水线与开发者。必须在目标平台上跑：macOS 打出的 worker 不能拿到 Windows 用，
反之亦然。Electron 开发态不跑本脚本；打包后的应用只消费这里产出的 onedir 目录。

输入：当前虚拟环境里的 Python 包、仓库内 ffmpeg/ffprobe/libass 及其同目录依赖库、字体、project schema。
`--desktop` 还会按平台收集 MLX（macOS）或 faster-whisper/ctranslate2（Windows）。
原生库优先来自 `scripts/prepare_native.py` 写入的 `.local/native/`。
输出：`dist/<name>/` 目录。桌面模式额外写 `dist/seiko-worker/build.json`（worker manifest）。

网络：本脚本自己不下载模型。PyInstaller 只收集已安装的包。若环境缺依赖会直接失败。

PyInstaller onedir 是什么：
PyInstaller 把 Python 解释器和依赖冻成可执行文件。`--onedir` 表示产出一个目录：
里面有启动器（`seiko-worker` 或 `kana-engine`）和 `_internal/`（解释器、.so/.dll、数据文件）。
相对的 `--onefile` 会打成单个文件，启动时再解压到临时目录；本项目选 onedir，
因为桌面包体积大、含大量原生库，onedir 更易审计、签名和替换。
Electron 打包时把整个 `seiko-worker` 目录拷进应用的 Resources，而不是只拷一个 exe。

worker manifest（`build.json`）记录：版本、源码摘要 `sourceDigest`、git commit、
可执行文件 sha256、平台。后续 `package_desktop.py` / `package_windows.py` 会调用
`verify_worker()`：源码变了或二进制被改过，就拒绝打包，避免把陈旧 worker 装进应用。

为什么 Windows 打包必须在 Windows 上：PyInstaller 收集的是当前操作系统的解释器和
原生库（`.pyd`/`.dll` vs `.so`/`.dylib`），ASR 后端也按平台选择。在 macOS 上无法
生成可在 Windows 运行的 `seiko-worker.exe`。

本产物不是已签名、已公证的公开发行包。

Python 语法（本文件首次说明）：
- `os.environ.copy()`：复制环境变量 dict，改副本不影响当前进程已有的其它变量。
- `importlib.util.find_spec('torchvision').origin`：找到已安装包的路径，再收集其原生库。
- `Path.glob(pattern)`：按通配符列出文件。
"""
import os
import subprocess
import sys
import argparse
import importlib.util
import json
from pathlib import Path

from kana_engine.runtime import executable, executable_name, libass_path, resource_root
from version import synchronize
from build_metadata import worker_source_digest, sha256, source_commit

NATIVE_SUFFIXES = {'.dylib', '.dll'}
NATIVE_EXECUTABLES = {'ffmpeg', 'ffprobe', 'ffmpeg.exe', 'ffprobe.exe'}


MACHO_MAGICS = (b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xca\xfe\xba\xbe")


def sign_macos_worker(worker):
    """给 worker 目录里的 Mach-O 做 ad-hoc 签名。

    PyInstaller 从 hosted Python 拷出 `Python.framework` 后，原签名常常失效。
    `audit_bundle.py` 会对每个 Mach-O 执行 `codesign --verify`，不重新签名就会失败。
    必须在写 `build.json` 之前签名，因为签名会改变可执行文件的 sha256。
    """
    for path in worker.rglob("*"):
        if not path.is_file() or path.is_symlink():
            continue
        with path.open("rb") as stream:
            magic = stream.read(4)
        if magic in MACHO_MAGICS:
            subprocess.run(["codesign", "--force", "--sign", "-", str(path)], check=True)


def native_binaries():
    """收集要打进 worker `native/` 的可执行文件和同目录动态库。

    输入：无。通过 `executable()` / `libass_path()` 解析当前环境里的原生工具。
    输出：去重后的 `Path` 列表。除 ffmpeg、ffprobe、libass 外，还会带上它们
    所在目录里的 `.dylib` / `.dll`，这样 libass 的 freetype、harfbuzz 等依赖
    会一起进入 `_internal/native/`。
    失败：libass 找不到时抛 `SystemExit`。
    """
    library = libass_path()
    if not library:
        raise SystemExit('libass not found; run scripts/prepare_native.py')
    seeds = [Path(executable('ffmpeg')), Path(executable('ffprobe')), Path(library)]
    files = []
    seen = set()
    for seed in seeds:
        directory = seed.parent
        candidates = [seed]
        if directory.is_dir():
            candidates.extend(directory.iterdir())
        for path in candidates:
            if not path.is_file():
                continue
            if path.suffix.lower() not in NATIVE_SUFFIXES and path.name.lower() not in NATIVE_EXECUTABLES and path.resolve() != seed.resolve():
                continue
            key = path.resolve()
            if key in seen:
                continue
            seen.add(key)
            files.append(path)
    return files


def check_mlx_target(read_wheel):
    for name in ("mlx", "mlx-metal"):
        metadata = read_wheel(name) or ""
        tags = [line for line in metadata.splitlines() if line.startswith("Tag: ")]
        if not any(line.endswith("-macosx_15_0_arm64") for line in tags):
            raise RuntimeError(f"{name} 必须使用 macOS 15 arm64 构建，请按 requirements-audio.lock 重装依赖")


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--desktop',action='store_true');options=parser.parse_args()
    root = resource_root()
    version = synchronize(check=True)
    source_digest = worker_source_digest()
    env = os.environ.copy()
    # 把 PyInstaller 的配置/缓存放到仓库 .local，避免写到用户家目录。
    env["PYINSTALLER_CONFIG_DIR"] = str(root/".local/pyinstaller")
    # --clean：丢掉上次分析缓存；--noconfirm：覆盖 dist 时不询问。
    # --add-data / --add-binary 的语法是 `源路径:包内目标目录`。
    # --collect-all 会收集该包的代码、数据和动态库；--copy-metadata 保留发行版元数据，
    # 供运行时 `importlib.metadata.version(...)` 读取。
    args = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--name", 'seiko-worker' if options.desktop else 'kana-engine',
        "--distpath", str(root/"dist"), "--workpath", str(root/"build/pyinstaller"), "--specpath", str(root/"build"),
        "--paths", str(root/"engine"), "--add-data", f"{root/'docs/contracts/project.schema.json'}:docs/contracts",
        "--add-data", f"{root/'resources/fonts'}:resources/fonts",
        "--add-data", f"{root/'resources/readings'}:resources/readings",
        "--add-data", f"{root/'resources/licenses'}:resources/licenses",
        "--collect-all", "fugashi", "--collect-all", "unidic_lite",
        ]
    # --add-binary 的目标目录 `native` 会落到 onedir 的 `_internal/native/`。
    for library in native_binaries():
        args += ["--add-binary", f"{library}:native"]
    if options.desktop:
        args += ['--paths',str(root/'scripts'),'--add-data',f"{root/'docs/contracts/examples'}:docs/contracts/examples"]
        packages = ['stable_whisper','audio_separator','tiktoken','certifi']
        metadata = ['stable-ts','audio-separator']
        if sys.platform == 'darwin':
            from importlib.metadata import distribution
            check_mlx_target(lambda name: distribution(name).read_text("WHEEL"))
            packages += ['mlx','mlx_whisper']
            args += ['--hidden-import','safetensors.torch']
            metadata += ['mlx-whisper','mlx','mlx-metal']
        elif sys.platform == 'win32':
            packages += ['faster_whisper','ctranslate2']
            metadata += ['faster-whisper','ctranslate2']
        else:
            raise SystemExit(f'Unsupported desktop worker platform: {sys.platform}')
        for package in packages:
            args += ['--collect-all',package]
        args += ['--collect-data','whisper','--copy-metadata','openai-whisper']
        vision=Path(importlib.util.find_spec('torchvision').origin).parent
        for pattern in ('*.so','*.dll','*.pyd'):
            for library in vision.glob(pattern):
                args += ['--add-binary',f'{library}:torchvision']
        args += ['--collect-submodules','scipy','--collect-submodules','librosa']
        for name in metadata:
            args += ['--copy-metadata', name]
        # SciPy 1.18 moved these lazy imports from _lib to _external; older
        # PyInstaller hooks only know the previous path.
        # hidden-import：告诉 PyInstaller 即使静态分析没看到，也要把这些模块打进去。
        for module in ('scipy._external.array_api_compat.numpy.fft','scipy._external.array_api_compat.numpy.linalg'):
            args += ['--hidden-import',module]
    args.append(str(root/('scripts/desktop_worker.py' if options.desktop else 'scripts/engine_entry.py')))
    subprocess.run(args, cwd=root, env=env, check=True)
    if options.desktop:
        if source_digest != worker_source_digest():
            raise RuntimeError('Worker sources changed during build; rebuild before packaging')
        worker=root/'dist/seiko-worker'
        if sys.platform == 'darwin':
            def bundled_wheel(name):
                wheel, = (worker / "_internal").glob(name.replace("-", "_") + "-*.dist-info/WHEEL")
                return wheel.read_text()
            check_mlx_target(bundled_wheel)
            sign_macos_worker(worker)
        (worker/'build.json').write_text(json.dumps({'version':version,'sourceDigest':source_digest,
            'sourceCommit':source_commit(),'executableSha256':sha256(worker/executable_name('seiko-worker')),
            'platform':sys.platform},indent=2)+'\n')


if __name__ == "__main__": main()
