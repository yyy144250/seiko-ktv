"""Trace release assets back to committed sources and a specific worker build.

命令：本文件主要作为库被打包脚本 import，没有独立的用户 CLI。
相关命令由调用方发出，例如 `package_desktop.py`、`package_windows.py`、`publish_release.py`、
`build_engine.py --desktop`。

调用方：打包流水线。开发者排查「worker 是否过期」时也可以在 Python 里调用这些函数。

输入/输出：
- `sha256(file)`：文件的 SHA-256 十六进制摘要。
- `worker_source_digest()`：对 VERSION、依赖锁、引擎、scripts、contracts、resources 做稳定摘要。
- `source_commit()`：当前 git HEAD。
- `require_clean()`：工作区有未提交改动则失败（发布打包用）。
- `verify_worker(worker)`：读取 worker 目录里的 `build.json`（worker manifest），
  核对版本、源码摘要和可执行文件哈希；通过则返回该 manifest。

网络：不需要。只读本地文件并调用 git。

worker manifest 是打包链路的交接凭证：`build_engine.py --desktop` 写入，
桌面/Windows 组装脚本在拷贝 worker 之前读取。这样应用里的 `Resources/build.json`
能追溯到「哪一次 worker 构建、哪一份源码」。

发布校验和：`publish_release.py` 与 `package_*.py --release` 用这里的 `sha256`
填写 `SHA256SUMS.txt` 和 `release.json` 的 assets 列表。

Python 语法（本文件首次说明）：
- `hashlib.sha256()`：增量哈希对象；大文件按 1 MiB 一块读，避免一次载入内存。
- `iter(lambda: stream.read(n), b'')`：反复调用 lambda，直到读到空字节 `b''` 为止。
- `Path.rglob('*')`：递归遍历。
- `relative_to(root)`：得到相对路径，使摘要不依赖仓库放在磁盘的哪一层。
"""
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
