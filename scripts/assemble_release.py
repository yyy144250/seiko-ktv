"""Merge macOS and Windows package outputs into one publishable directory.

命令：`python scripts/assemble_release.py --macos DIR --windows DIR --output DIR`

调用方：GitHub Actions 的 publish 任务，以及本地已经分别打好两个平台包之后。
Electron 不调用本脚本。`package_desktop.py` 与 `package_windows.py` 各自写出
自己的 `release.json`；两边的文件名相同，不能直接丢进同一个目录。

输入：
- `--macos`：含 `seiko-<version>-macos-arm64.zip`、`.dmg` 和 macOS `release.json`。
- `--windows`：含 `seiko-<version>-windows-x64.zip` 和 Windows `release.json`。
- `--output`：必须尚不存在。
输出：合并后的三个安装包、一份总 `release.json` 和 `SHA256SUMS.txt`。

网络：不需要。

为什么要合并：`publish_release.py` 一次只发布一个 GitHub Release。
两个平台必须指向同一个 VERSION、同一个 git commit，否则用户会下到
对不上的安装包。

Python 语法（本文件首次说明）：
- `shutil.copy2`：复制文件并尽量保留修改时间。
- 字典的 `{**a, **b}`：合并两个 dict，后者覆盖同名键。
"""
import argparse
import json
import shutil
from pathlib import Path

from build_metadata import sha256, source_commit
from version import synchronize


def expected_assets(version):
    """返回当前版本必须具备的三个发布文件名。"""
    return {
        f"seiko-{version}-macos-arm64.zip",
        f"seiko-{version}-macos-arm64.dmg",
        f"seiko-{version}-windows-x64.zip",
    }


def load_platform_manifest(directory, platform, version, commit):
    """读取并核对单个平台的 release.json 与安装包。

    输入：directory 平台产物目录，platform 为 `darwin` 或 `win32`。
    输出：`(manifest, files)`，files 是该平台安装包路径列表。
    失败：版本、commit、平台或文件摘要不一致时抛 `ValueError`。
    """
    directory = Path(directory)
    manifest = json.loads((directory / "release.json").read_text())
    tag = "v" + version
    if manifest.get("version") != version or manifest.get("tag") != tag or manifest.get("sourceCommit") != commit:
        raise ValueError(f"{platform} manifest does not match the current version commit")
    if manifest.get("platform") != platform:
        raise ValueError(f"Expected {platform} manifest, found {manifest.get('platform')}")
    files = []
    for asset in manifest["assets"]:
        file = directory / asset["name"]
        if not file.is_file() or file.stat().st_size != asset["bytes"] or sha256(file) != asset["sha256"]:
            raise ValueError(f"Artifact verification failed: {asset['name']}")
        files.append(file)
    return manifest, files


def assemble(macos, windows, output, version=None, commit=None):
    """合并两个平台的产物目录。

    输入：macos / windows / output 路径；version 与 commit 默认读当前仓库。
    输出：output 目录。
    失败：输出已存在、资产集合不对或校验失败时抛错。
    """
    version = version or synchronize(check=True)
    commit = commit or source_commit()
    output = Path(output)
    if output.exists():
        raise SystemExit("Output exists; choose a new --output path")
    macos_manifest, macos_files = load_platform_manifest(macos, "darwin", version, commit)
    windows_manifest, windows_files = load_platform_manifest(windows, "win32", version, commit)
    files = [*macos_files, *windows_files]
    names = {file.name for file in files}
    if names != expected_assets(version):
        raise ValueError("Unexpected release assets")
    output.mkdir(parents=True)
    copied = []
    for file in files:
        target = output / file.name
        shutil.copy2(file, target)
        copied.append(target)
    manifest = {
        "version": version,
        "tag": "v" + version,
        "sourceCommit": commit,
        "platforms": {"darwin": macos_manifest, "win32": windows_manifest},
        "assets": [{"name": file.name, "bytes": file.stat().st_size, "sha256": sha256(file)} for file in copied],
    }
    metadata = output / "release.json"
    metadata.write_text(json.dumps(manifest, indent=2) + "\n")
    checksums = output / "SHA256SUMS.txt"
    checksums.write_text("".join(f"{sha256(file)}  {file.name}\n" for file in [*copied, metadata]))
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--macos", type=Path, required=True)
    parser.add_argument("--windows", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    print(assemble(args.macos, args.windows, args.output))


if __name__ == "__main__":
    main()
