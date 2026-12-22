"""Synchronize release versions from VERSION; --check makes drift a build error.

命令：`python scripts/version.py` 按根目录 `VERSION` 写回各处版本号。
      `python scripts/version.py --check` 只检查是否漂移，不改文件；漂移则失败。

调用方：开发者在改版本后手动同步；打包脚本（`build_engine.py`、`package_desktop.py`、
`package_windows.py`、`publish_release.py`）内部调用 `synchronize(check=True)`，
发现漂移就拒绝继续。Electron 运行时从 `package.json` 读版本，不直接跑本脚本。

输入：`VERSION` 文件，必须是 `MAJOR.MINOR.PATCH` 数字版本。
输出：同步时改写 `apps/desktop/package.json`、`package-lock.json` 的根版本、
`pyproject.toml`、`engine/kana_engine/__init__.py`。stdout 打印版本字符串。
依赖包自己的 version 字段不会被改。

网络：不需要。

Python 语法（本文件首次说明）：
- `re.fullmatch`：整串匹配；这里禁止 `0.2.03` 这种前导零。
- `str.replace(old, new, 1)`：只替换第一次出现，避免误伤文件里其它相同文本。
- `re.sub(..., count=1, flags=re.M)`：多行模式下只替换第一处行首版本字段。
"""
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def release_version(root=ROOT):
    version = (root / 'VERSION').read_text().strip()
    if not re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', version):
        raise ValueError('VERSION must contain a numeric MAJOR.MINOR.PATCH version')
    return version


def synchronize(root=ROOT, check=False):
    version = release_version(root)
    changes = {}
    for name in ('apps/desktop/package.json', 'apps/desktop/package-lock.json'):
        file = root / name
        text = file.read_text()
        # Change only this project's root versions, never dependency versions.
        data = json.loads(text)
        if data['version'] != version:
            text = text.replace(f'"version": "{data["version"]}"', f'"version": "{version}"', 1)
        if 'packages' in data and data['packages']['']['version'] != version:
            section = text.index('"packages"')
            text = text[:section] + text[section:].replace(f'"version": "{data["packages"][""]["version"]}"', f'"version": "{version}"', 1)
        changes[file] = text
    file = root / 'pyproject.toml'
    changes[file] = re.sub(r'^version = "[^"]+"$', f'version = "{version}"', file.read_text(), count=1, flags=re.M)
    file = root / 'engine/kana_engine/__init__.py'
    changes[file] = re.sub(r'^__version__ = "[^"]+"$', f'__version__ = "{version}"', file.read_text(), count=1, flags=re.M)
    mismatched = [p for p, text in changes.items() if p.read_text() != text]
    if check and mismatched:
        raise ValueError('Version drift: ' + ', '.join(str(p.relative_to(root)) for p in mismatched) + '; run scripts/version.py')
    for file in mismatched:
        file.write_text(changes[file])
    return version


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    print(synchronize(check=args.check))
