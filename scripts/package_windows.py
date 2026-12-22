"""Assemble a Windows x64 seiko folder and ZIP. Must run on Windows.

命令：`python scripts/package_windows.py [--output PATH] [--release]`

调用方：打包流水线与开发者。必须在 Windows x64 上运行。
macOS 请用 `scripts/package_desktop.py`。Electron 运行时不调用本脚本。
前置步骤：在同一台 Windows 机器上执行 `scripts/build_engine.py --desktop`，
得到带 `seiko-worker.exe` 的 onedir 目录。

输入：已通过 `verify_worker` 的 `dist/seiko-worker/`、已在 Windows 上 `npm ci` 过的
`apps/desktop`（需要 Windows 版 Electron，即 `electron.exe`）。
`--output` 目录必须尚不存在。
输出：扁平的应用目录（内含 `seiko.exe`）以及 ZIP。`--release` 时再写
`release.json` 与 `SHA256SUMS.txt`。当前 Windows 包标记为 unsigned、未公证。

网络：`npm run build` 使用本地 node_modules。本脚本不做代码签名，也不访问 Apple 公证。

为什么 Windows 打包必须在 Windows 上跑：
1. PyInstaller onedir 里的 `seiko-worker.exe`、`.pyd`、`.dll` 是 Windows 原生格式，
   只能在 Windows 上收集和链接；macOS 打出来的 worker 无法在 Windows 加载。
2. `node_modules/electron/dist` 必须是 Windows 的 Electron 运行时（`electron.exe`），
   在 macOS 上 npm 安装到的是 `Electron.app`，布局完全不同。
3. `npm run build` 这里使用 `shell=True`，因为 Windows 上 `npm` 通常是 `.cmd` 脚本，
   不经过 shell 时 `subprocess` 可能找不到它。
4. 桌面 ASR 后端在 Windows 上是 faster-whisper/ctranslate2，与 macOS 的 MLX 不是同一套库。

Electron 应用组装（Windows 与 macOS 的差别）：
Windows 没有 `.app` bundle。做法是把 Electron 的 `dist` 目录整份拷到输出路径，
把 `electron.exe` 改名为 `seiko.exe`，再在 `resources/app/` 放入业务代码，
在 `resources/seiko-worker/` 放入 worker onedir。用户运行 `seiko.exe` 即可。
图标目前复用 `resources/macos/seiko.png` 拷到 resources，供窗口/任务栏使用。

ZIP：`shutil.make_archive` 把整个输出目录打成 zip。
release checksums：与 macOS 相同，`--release` 要求干净工作区，文件名带
`windows-x64`，`release.json` + `SHA256SUMS.txt` 记录 sha256。
本脚本的 `--release` 资产列表目前只包含 ZIP（没有 DMG）。

Python 语法（本文件首次说明）：
- `sys.platform != 'win32'`：Windows 上即使是 64 位，平台名也是 `win32`。
- `Path.rename`：在同一文件系统上改名；这里把 electron.exe 改成 seiko.exe。
- `archive.with_suffix('')`：去掉 `.zip` 后缀，因为 `make_archive` 会自己再补上。
"""
import argparse
import json
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from version import synchronize
from build_metadata import verify_worker, source_commit, require_clean, sha256

ROOT = Path(__file__).resolve().parents[1]
APP_ICON = ROOT / 'resources/macos/seiko.png'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'dist/seiko-windows')
    parser.add_argument('--release', action='store_true', help='Require a clean commit and produce versioned release assets')
    args = parser.parse_args()
    if sys.platform != 'win32':
        raise SystemExit('Windows packaging must run on Windows x64')
    args.output = args.output.resolve()
    version = synchronize(check=True)
    if args.release:
        require_clean()
    if args.output.exists():
        raise SystemExit('Output exists; choose a new --output path')
    worker = ROOT / 'dist/seiko-worker'
    if not (worker / 'seiko-worker.exe').is_file():
        raise SystemExit('Build the desktop worker first: scripts/build_engine.py --desktop')
    worker_manifest = verify_worker(worker)
    commit = source_commit()
    asset_name = f'seiko-{version}-windows-x64'
    archive = (args.output.parent / (asset_name + '.zip')) if args.release else args.output.with_suffix('.zip')
    metadata = args.output.parent / 'release.json'
    checksums = args.output.parent / 'SHA256SUMS.txt'
    for file in [archive, metadata if args.release else None, checksums if args.release else None]:
        if file and file.exists():
            raise SystemExit(f'Output already exists: {file}')
    desktop = ROOT / 'apps/desktop'
    subprocess.run(['npm', 'run', 'build'], cwd=desktop, check=True, shell=True)
    electron = desktop / 'node_modules/electron/dist'
    if not (electron / 'electron.exe').is_file():
        raise SystemExit('Windows Electron runtime missing; run npm ci in apps/desktop on Windows')
    shutil.copytree(electron, args.output)
    (args.output / 'electron.exe').rename(args.output / 'seiko.exe')
    resources = args.output / 'resources'
    app = resources / 'app'
    app.mkdir()
    for name in ('electron', 'shared', 'ui'):
        shutil.copytree(desktop / name, app / name)
    package = json.loads((desktop / 'package.json').read_text())
    package = {key: package[key] for key in ('name', 'version', 'type', 'main')}
    (app / 'package.json').write_text(json.dumps(package, indent=2))
    shutil.copytree(worker, resources / 'seiko-worker')
    if APP_ICON.is_file():
        shutil.copy2(APP_ICON, resources / 'seiko.png')
    build = {
        'version': version, 'tag': 'v' + version, 'sourceCommit': commit,
        'platform': 'win32', 'arch': 'x64',
        'builtAt': datetime.now(timezone.utc).isoformat(),
        'signature': 'unsigned', 'notarized': False, 'worker': worker_manifest,
    }
    (resources / 'build.json').write_text(json.dumps(build, indent=2) + '\n')
    shutil.make_archive(str(archive.with_suffix('')), 'zip', args.output)
    if args.release:
        require_clean()
        if source_commit() != commit:
            raise RuntimeError('Source commit changed during packaging')
        build['assets'] = [{'name': archive.name, 'bytes': archive.stat().st_size, 'sha256': sha256(archive)}]
        metadata.write_text(json.dumps(build, indent=2) + '\n')
        checksums.write_text(''.join(f'{sha256(file)}  {file.name}\n' for file in [archive, metadata]))
    print(json.dumps({'app': str(args.output / 'seiko.exe'), 'archive': str(archive), 'signature': 'unsigned'}))


if __name__ == '__main__':
    main()
