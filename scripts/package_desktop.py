"""Assemble a relocatable, ad-hoc signed seiko.app. Optional Developer ID signing.

命令：`python scripts/package_desktop.py [--output PATH] [--identity ID] [--notary-profile NAME] [--dmg] [--release]`

调用方：打包流水线与开发者。必须在 macOS 上运行；Windows 请用 `scripts/package_windows.py`。
Electron 运行时不调用本脚本。前置步骤是 `scripts/build_engine.py --desktop`，
可选再用 `scripts/audit_bundle.py dist/seiko-worker` 做静态检查。

输入：已构建且通过 `verify_worker` 的 `dist/seiko-worker/`、`apps/desktop` 源码、
macOS 图标、可选签名身份与公证 profile。`--output` 指向的 `.app` 必须尚不存在。
输出：可搬迁的 `seiko.app`、ZIP；`--dmg` 时另有 DMG。`--release` 时再写
`release.json` 与 `SHA256SUMS.txt`。stdout 打印产物路径 JSON。

网络：`npm run build` 使用本地已安装的 node_modules。公证（`--notary-profile`）
需要访问 Apple 公证服务。默认 ad-hoc 签名不访问 Apple。

Electron 应用组装（给未接触过 Electron 的读者）：
Electron 应用 = Chromium 外壳 + Node 主进程 + 网页 UI。本仓库不用 electron-builder
一键打包，而是手工组装 macOS 的 `.app` 目录：
1. 复制 `node_modules/electron/dist/Electron.app` 作为骨架（含 Electron 可执行文件和框架）。
2. 把业务代码 `electron/`、`shared/`、`ui/` 放进 `Contents/Resources/app/`，
   并写一份精简的 `package.json`（只保留 name/version/type/main）。
3. 把 PyInstaller onedir 的整个 `seiko-worker/` 放进 `Contents/Resources/seiko-worker/`。
   worker 不能放进 asar：asar 是 Electron 的只读归档，里面的原生可执行文件不好直接跑。
4. 改 `Info.plist`：可执行文件改名为 `seiko`，换 bundle id、版本、图标。
5. 写 `Contents/Resources/build.json`，记录版本、commit、签名类型和 worker manifest。

签名：
- 默认 `--identity -` 是 ad-hoc 签名：本机可以跑，但不是 Developer ID，也未公证。
- 传入真实 Developer ID 时加上 hardened runtime、timestamp 和 entitlements。
- `--deep` 会签嵌套代码；签完再用 `codesign --verify --deep --strict` 复查。
- 公证：把 ZIP 交给 `notarytool`，通过后 `stapler staple` 把票据钉到 `.app` 上，再重新打 ZIP。
  DMG 若公证，需先签 DMG 再提交。

DMG / ZIP：
- ZIP 用 `ditto -c -k --keepParent`，保留 `.app` 这一层目录，方便解压后直接看到应用。
- DMG 用 `hdiutil create ... -format UDZO` 做压缩磁盘映像，适合发给用户拖拽安装。

release checksums：
`--release` 要求干净的 git 工作区，产物文件名带版本和 `macos-arm64`。
`release.json` 记录每个资产的字节数和 sha256；`SHA256SUMS.txt` 再列出资产和
`release.json` 自身的摘要，供 `publish_release.py` 上传前复核。

为什么必须在 macOS 上打这个包：`.app` 结构、`codesign`、`ditto`、`hdiutil`、公证工具
都是 macOS 专有。Windows 的 Electron 布局是扁平目录 + `seiko.exe`，见 `package_windows.py`。

Python 语法（本文件首次说明）：
- `plistlib`：读写 macOS 的 Info.plist（二进制或 XML 属性列表）。
- `subprocess.run(..., check=True)`：跑外部命令，非零退出码则抛错。
- `shutil.copytree(..., symlinks=True)`：复制目录并保留符号链接（Electron 框架里有链接）。
"""
import argparse
import json
import plistlib
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from version import synchronize
from build_metadata import verify_worker, source_commit, require_clean, sha256

ROOT=Path(__file__).resolve().parents[1]
APP_ICON=ROOT/'resources/macos/seiko.icns'
APP_ICON_PNG=ROOT/'resources/macos/seiko.png'

def ensure_electron_runtime(desktop):
    """Download the Electron binary if npm ci did not install it.

    Electron 42 起不再使用 postinstall 下载运行时，第一次执行 electron
    或 install.js 才会把平台对应的二进制放到 node_modules/electron/dist。
    打包脚本直接复制 dist，所以必须在复制前显式安装。
    """
    desktop=Path(desktop).resolve()
    installer=desktop/'node_modules/electron/install.js'
    if not installer.is_file():
        raise SystemExit('Electron package missing; run npm ci in apps/desktop')
    subprocess.run(['node', str(installer)], cwd=desktop, check=True)
    runtime=desktop/'node_modules/electron/dist'
    expected=runtime/'Electron.app' if sys.platform=='darwin' else runtime/'electron.exe'
    if not expected.exists():
        raise SystemExit(f'Electron runtime missing after install: {expected}')

def install_app_icon(resources, icon=APP_ICON, png=APP_ICON_PNG):
    if not icon.is_file():raise SystemExit(f'Missing app icon: {icon}')
    if not png.is_file():raise SystemExit(f'Missing dock icon: {png}')
    shutil.copy2(icon, resources/'seiko.icns')
    shutil.copy2(png, resources/'seiko.png')
    leftover=resources/'electron.icns'
    if leftover.exists():leftover.unlink()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output',type=Path,default=ROOT/'dist/seiko.app')
    parser.add_argument('--identity',default='-')
    parser.add_argument('--notary-profile')
    parser.add_argument('--dmg',action='store_true')
    parser.add_argument('--release',action='store_true',help='Require a clean commit and produce versioned release assets')
    args=parser.parse_args()
    if sys.platform != 'darwin':
        raise SystemExit('macOS packaging must run on macOS; use scripts/package_windows.py on Windows')
    args.output=args.output.resolve()
    version=synchronize(check=True)
    if args.release:require_clean()
    if args.notary_profile and args.identity=='-':raise SystemExit('Notarization requires a Developer ID identity')
    if args.output.exists():raise SystemExit('Output exists; choose a new --output path')
    worker=ROOT/'dist/seiko-worker'
    if not (worker/'seiko-worker').is_file():raise SystemExit('Build the desktop worker first: scripts/build_engine.py --desktop')
    worker_manifest=verify_worker(worker)
    commit=source_commit()
    asset_name=f'seiko-{version}-macos-arm64'
    archive=args.output.parent/(asset_name+'.zip') if args.release else args.output.with_suffix('.zip')
    dmg=(args.output.parent/(asset_name+'.dmg') if args.release else args.output.with_suffix('.dmg')) if args.dmg else None
    metadata=args.output.parent/'release.json';checksums=args.output.parent/'SHA256SUMS.txt'
    for file in [archive,dmg,metadata if args.release else None,checksums if args.release else None]:
        if file and file.exists():raise SystemExit(f'Output already exists: {file}')
    desktop=ROOT/'apps/desktop'
    subprocess.run(['npm','run','build'],cwd=desktop,check=True)
    # Electron 42 起不再在 npm ci 的 postinstall 里下载运行时，打包前要显式安装。
    ensure_electron_runtime(desktop)
    # Electron.app 是模板骨架；后面会改名、换图标、塞进业务代码和 worker。
    shutil.copytree(desktop/'node_modules/electron/dist/Electron.app',args.output,symlinks=True)
    contents=args.output/'Contents';resources=contents/'Resources';app=resources/'app'
    app.mkdir()
    for name in ('electron','shared','ui'):shutil.copytree(desktop/name,app/name)
    package=json.loads((desktop/'package.json').read_text())
    package={key:package[key] for key in ('name','version','type','main')}
    (app/'package.json').write_text(json.dumps(package,indent=2))
    shutil.copytree(worker,resources/'seiko-worker',symlinks=True)
    install_app_icon(resources)
    with (contents/'Info.plist').open('rb') as stream:info=plistlib.load(stream)
    (contents/'MacOS'/info['CFBundleExecutable']).rename(contents/'MacOS/seiko')
    info.update(CFBundleExecutable='seiko',CFBundleDisplayName='seiko',CFBundleName='seiko',CFBundleIdentifier='app.seiko.desktop',CFBundleShortVersionString=version,CFBundleVersion=version,CFBundleIconFile='seiko.icns')
    with (contents/'Info.plist').open('wb') as stream:plistlib.dump(info,stream)
    build={'version':version,'tag':'v'+version,'sourceCommit':commit,'platform':'darwin','arch':'arm64',
           'builtAt':datetime.now(timezone.utc).isoformat(),'signature':'ad-hoc' if args.identity=='-' else 'Developer ID',
           'notarized':bool(args.notary_profile),'worker':worker_manifest}
    (resources/'build.json').write_text(json.dumps(build,indent=2)+'\n')
    # Keep package.name for model-key compatibility; display/bundle identity is
    # separate and new packaged data lives under Application Support/seiko.
    # 补充：package.json 的 name 仍来自开发态配置，避免模型缓存键跟着显示名一起变。
    # 用户看见的应用名由 Info.plist 的 CFBundleDisplayName 决定。
    sign=['codesign','--force','--deep','--sign',args.identity]
    if args.identity!='-':sign+=['--options','runtime','--timestamp','--entitlements',str(ROOT/'resources/macos/entitlements.plist')]
    subprocess.run([*sign,str(args.output)],check=True)
    subprocess.run(['codesign','--verify','--deep','--strict',str(args.output)],check=True)
    subprocess.run(['ditto','-c','-k','--keepParent',str(args.output),str(archive)],check=True)
    if args.notary_profile:
        subprocess.run(['xcrun','notarytool','submit',str(archive),'--keychain-profile',args.notary_profile,'--wait'],check=True)
        subprocess.run(['xcrun','stapler','staple',str(args.output)],check=True)
        subprocess.run(['ditto','-c','-k','--keepParent',str(args.output),str(archive)],check=True)
    if dmg:
        if dmg.exists():raise SystemExit('DMG already exists; choose a new output path')
        subprocess.run(['hdiutil','create','-volname','seiko','-srcfolder',str(args.output),'-ov','-format','UDZO',str(dmg)],check=True)
        if args.notary_profile:
            subprocess.run(['codesign','--sign',args.identity,'--timestamp',str(dmg)],check=True)
            subprocess.run(['xcrun','notarytool','submit',str(dmg),'--keychain-profile',args.notary_profile,'--wait'],check=True)
            subprocess.run(['xcrun','stapler','staple',str(dmg)],check=True)
    if args.release:
        require_clean()
        if source_commit()!=commit:raise RuntimeError('Source commit changed during packaging')
        files=[file for file in [archive,dmg] if file]
        build['assets']=[{'name':file.name,'bytes':file.stat().st_size,'sha256':sha256(file)} for file in files]
        metadata.write_text(json.dumps(build,indent=2)+'\n')
        checksums.write_text(''.join(f'{sha256(file)}  {file.name}\n' for file in [*files,metadata]))
    print(json.dumps({'app':str(args.output),'archive':str(archive),'dmg':str(dmg) if dmg else None,'signature':'ad-hoc' if args.identity=='-' else 'Developer ID','notarized':bool(args.notary_profile)}))

if __name__=='__main__':main()
