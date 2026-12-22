"""Assemble a relocatable, ad-hoc signed seiko.app. Optional Developer ID signing."""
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
