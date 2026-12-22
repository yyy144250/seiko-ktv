"""Assemble a Windows x64 seiko folder and ZIP. Must run on Windows."""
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
