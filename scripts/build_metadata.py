"""Trace release assets back to committed sources and a specific worker build."""
import hashlib
import json
import subprocess
from pathlib import Path
from version import ROOT, release_version


def sha256(file):
    value = hashlib.sha256()
    with Path(file).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def worker_source_digest(root=ROOT):
    files = [root/'VERSION', root/'pyproject.toml', *root.glob('requirements-*.lock')]
    files += [file for name in ('engine/kana_engine', 'scripts', 'docs/contracts', 'resources')
              for file in (root/name).rglob('*') if file.is_file() and '__pycache__' not in file.parts and file.suffix not in ('.pyc', '.pyo')]
    digest = hashlib.sha256()
    for file in sorted(files):
        digest.update(str(file.relative_to(root)).encode() + b'\0' + sha256(file).encode() + b'\n')
    return digest.hexdigest()


def source_commit(root=ROOT):
    return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()


def require_clean(root=ROOT):
    if subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=normal'], cwd=root):
        raise ValueError('Commit all source changes before packaging a release')


def verify_worker(worker, root=ROOT):
    manifest = json.loads((worker/'build.json').read_text())
    if manifest['version'] != release_version(root) or manifest['sourceDigest'] != worker_source_digest(root):
        raise ValueError('Worker build is stale; run scripts/build_engine.py --desktop')
    executable = worker / ('seiko-worker.exe' if (worker/'seiko-worker.exe').is_file() else 'seiko-worker')
    if manifest['executableSha256'] != sha256(executable):
        raise ValueError('Worker executable changed since build')
    return manifest
