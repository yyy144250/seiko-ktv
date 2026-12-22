"""Audit native linkage of a local PyInstaller macOS engine bundle.

命令：`python scripts/audit_bundle.py <bundle_dir>`
例如：`python scripts/audit_bundle.py dist/seiko-worker`

调用方：打包流水线与开发者，在 `build_engine.py` 之后、`package_desktop.py` 之前做静态检查。
Electron 运行时不调用本脚本。

输入：PyInstaller onedir 目录（或其它含 Mach-O 的本地 bundle）。
输出：stdout JSON 报告。若没有 Mach-O、存在构建机绝对路径依赖/RPATH、或 codesign 校验失败，
进程以退出码 1 结束。

网络：不需要。调用本机 `otool` 与 `codesign`。

这是 macOS 专用审计：Mach-O 是 Apple 平台的可执行文件/动态库格式。
检查三件事：
1. `otool -L`：动态依赖里是否出现 `/opt/`、`/Users/`、`/usr/local/` 这类构建机路径。
   若有，换一台没装 Homebrew 的 Mac 就会找不到库。
2. `otool -l` 里的 `LC_RPATH`：运行时库搜索路径是否同样指向构建机。
3. `codesign --verify`：当前文件签名是否有效（开发包多为 ad-hoc）。

局限（报告里的 limitations 字段也会写明）：这是构建机上的静态检查，
不能代替 Developer ID 签名、公证，也不能代替干净 macOS 安装测试。

Python 语法（本文件首次说明）：
- `bytes` 字面量 `b"\\xcf\\xfa\\xed\\xfe"`：Mach-O 文件头魔数，用来识别二进制而不靠扩展名。
- `subprocess.check_output`：跑命令并返回 stdout 字符串。
- `raise SystemExit(1)`：以失败退出码结束进程。
"""
import argparse
import json
import subprocess
from pathlib import Path


def audit(root):
    dependencies, search_paths, invalid_signatures, binaries = [], [], [], []
    for path in root.rglob("*"):
        if not path.is_file() or path.is_symlink():
            continue
        with path.open("rb") as stream:
            magic = stream.read(4)
        if magic not in (b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xca\xfe\xba\xbe"):
            continue
        relative = str(path.relative_to(root))
        binaries.append(relative)
        listing = subprocess.check_output(["otool", "-L", str(path)], text=True)
        for line in listing.splitlines()[1:]:
            name = line.strip().split(" (")[0]
            if name.startswith(("/opt/", "/Users/", "/usr/local/")):
                dependencies.append({"binary": relative, "dependency": name})
        commands = subprocess.check_output(["otool", "-l", str(path)], text=True)
        lines = commands.splitlines()
        for i, line in enumerate(lines):
            if line.strip() == "cmd LC_RPATH":
                entry = lines[i+2].strip()
                if any(prefix in entry for prefix in ("/opt/", "/Users/", "/usr/local/")):
                    search_paths.append({"binary": relative, "rpath": entry})
        result = subprocess.run(["codesign", "--verify", str(path)], capture_output=True)
        if result.returncode:
            invalid_signatures.append(relative)
    return {
        "machOBinaries": len(binaries), "externalBuildMachineDependencies": dependencies,
        "externalBuildMachineSearchPaths": search_paths, "invalidCodeSignatures": invalid_signatures,
        "bundleBytes": sum(p.stat().st_size for p in root.rglob("*") if p.is_file() and not p.is_symlink()),
        "limitations": ["Static linkage/signature audit on the build host", "Ad-hoc signature is not Developer ID signing or notarization", "Not a clean macOS installation test"],
    }


def main():
    parser = argparse.ArgumentParser(); parser.add_argument("bundle", type=Path)
    args = parser.parse_args()
    result = audit(args.bundle.resolve())
    print(json.dumps(result, indent=2))
    if not result["machOBinaries"] or result["externalBuildMachineDependencies"] or result["externalBuildMachineSearchPaths"] or result["invalidCodeSignatures"]:
        raise SystemExit(1)


if __name__ == "__main__": main()
