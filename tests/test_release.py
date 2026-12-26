# 覆盖：版本号同步、worker 构建清单校验、macOS 应用图标替换、发布草稿匹配，以及双平台产物合并与原生工具校验。
# pytest 会自动收集以 test_ 开头的函数。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from version import synchronize, release_version
from build_metadata import worker_source_digest, verify_worker, sha256
from publish_release import select_draft, verify_release_directory
from assemble_release import assemble, expected_assets
from prepare_native import download, find_windows_libass, pe_imports, windows_native_path, windows_path_entries
from package_desktop import ensure_electron_runtime, install_app_icon


def fixture(tmp_path):
    files={
        'VERSION':'0.2.3\n',
        'apps/desktop/package.json':json.dumps({'version':'0.0.1'},indent=2),
        'apps/desktop/package-lock.json':json.dumps({'version':'0.0.1','packages':{'':{'version':'0.0.1'},'node_modules/example':{'version':'0.0.1'}}},indent=2),
        'pyproject.toml':'[project]\nversion = "0.0.1"\n',
        'engine/kana_engine/__init__.py':'__version__ = "0.0.1"\n',
        'scripts/worker.py':'print("worker")\n',
    }
    for name,text in files.items():
        path=tmp_path/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_text(text)
    return tmp_path


# 同步版本只改本仓库自己的版本字段，依赖版本不动；非法 VERSION 文本必须拒绝。
def test_version_sync_preserves_dependency_versions_and_detects_drift(tmp_path):
    root=fixture(tmp_path)
    with pytest.raises(ValueError,match='Version drift'):synchronize(root,check=True)
    assert synchronize(root)=='0.2.3'
    assert synchronize(root,check=True)=='0.2.3'
    lock=json.loads((root/'apps/desktop/package-lock.json').read_text())
    assert lock['packages']['']['version']=='0.2.3'
    assert lock['packages']['node_modules/example']['version']=='0.0.1'
    (root/'VERSION').write_text('0.2.03')
    with pytest.raises(ValueError):release_version(root)


# worker 清单必须对应当前源码摘要；源码过期或可执行文件被改过都要拒绝。
def test_worker_manifest_rejects_stale_sources_and_modified_executable(tmp_path):
    root=fixture(tmp_path);synchronize(root)
    worker=root/'dist/seiko-worker';worker.mkdir(parents=True)
    executable=worker/'seiko-worker';executable.write_bytes(b'worker')
    manifest={'version':'0.2.3','sourceDigest':worker_source_digest(root),'executableSha256':sha256(executable)}
    (worker/'build.json').write_text(json.dumps(manifest))
    assert verify_worker(worker,root)==manifest
    (root/'scripts/worker.py').write_text('print("new code")\n')
    with pytest.raises(ValueError,match='stale'):verify_worker(worker,root)
    manifest['sourceDigest']=worker_source_digest(root);(worker/'build.json').write_text(json.dumps(manifest))
    executable.write_bytes(b'other binary')
    with pytest.raises(ValueError,match='executable changed'):verify_worker(worker,root)


# 打包 macOS 应用时，要用项目自己的图标替换 Electron 默认图标。
def test_macos_app_icon_replaces_electron_default(tmp_path):
    icon=Path(__file__).resolve().parents[1]/'resources/macos/seiko.icns'
    png=Path(__file__).resolve().parents[1]/'resources/macos/seiko.png'
    assert icon.read_bytes()[:4]==b'icns'
    assert png.read_bytes()[:8]==b'\x89PNG\r\n\x1a\n'
    resources=tmp_path/'Resources';resources.mkdir()
    (resources/'electron.icns').write_bytes(b'electron')
    install_app_icon(resources, icon, png)
    assert (resources/'seiko.icns').read_bytes()[:4]==b'icns'
    assert (resources/'seiko.png').read_bytes()[:8]==b'\x89PNG\r\n\x1a\n'
    assert not (resources/'electron.icns').exists()


# 发布时只选标签完全匹配的那一条草稿；没有匹配或匹配到多条都要失败。
def test_release_lookup_selects_only_the_exact_draft_tag():
    releases=[{'id':1,'tag_name':'v0.1.0','draft':False},
              {'id':2,'tag_name':'v0.2.0','draft':True},
              {'id':3,'tag_name':'v0.1.0','draft':True}]
    assert select_draft(releases,'v0.1.0')['id']==3
    with pytest.raises(ValueError):select_draft(releases,'v0.3.0')
    with pytest.raises(ValueError):select_draft(releases+[releases[-1]],'v0.1.0')


def write_platform_release(directory, version, commit, platform, assets):
    directory.mkdir(parents=True)
    records=[]
    for name, payload in assets.items():
        file=directory/name
        file.write_bytes(payload)
        records.append({'name':name,'bytes':file.stat().st_size,'sha256':sha256(file)})
    manifest={'version':version,'tag':'v'+version,'sourceCommit':commit,'platform':platform,'assets':records}
    (directory/'release.json').write_text(json.dumps(manifest))
    return directory


# 双平台产物必须合成同一份清单；缺文件或 commit 不一致时不能发布。
def test_assemble_release_requires_matching_macos_and_windows_assets(tmp_path):
    version='0.4.0';commit='abc123'
    macos=write_platform_release(tmp_path/'macos', version, commit, 'darwin', {
        f'seiko-{version}-macos-arm64.zip': b'mac-zip',
        f'seiko-{version}-macos-arm64.dmg': b'mac-dmg',
    })
    windows=write_platform_release(tmp_path/'windows', version, commit, 'win32', {
        f'seiko-{version}-windows-x64.zip': b'win-zip',
    })
    output=assemble(macos, windows, tmp_path/'combined', version=version, commit=commit)
    files=verify_release_directory(output, version, commit)
    assert {file.name for file in files}==expected_assets(version)|{'release.json','SHA256SUMS.txt'}
    (windows/'release.json').write_text(json.dumps({
        'version':version,'tag':'v'+version,'sourceCommit':'other','platform':'win32',
        'assets':json.loads((windows/'release.json').read_text())['assets'],
    }))
    with pytest.raises(ValueError, match='does not match'):
        assemble(macos, windows, tmp_path/'mismatch', version=version, commit=commit)


# 原生工具下载必须核对 SHA-256，避免把被替换的压缩包打进安装包。
def test_prepare_native_download_rejects_checksum_mismatch(tmp_path):
    source=tmp_path/'blob.bin';source.write_bytes(b'abc')
    with pytest.raises(ValueError, match='Checksum mismatch'):
        download(source.as_uri(), tmp_path/'out.bin', '0'*64)


# PE 导入表解析失败时要明确报错，避免 Windows 打包时漏拷依赖 DLL。
def test_pe_imports_reject_non_pe_files(tmp_path):
    path=tmp_path/'not-a-dll.bin';path.write_bytes(b'not pe')
    with pytest.raises(ValueError, match='Not a PE file'):
        pe_imports(path)


# Git Bash 路径和被拆开的 Windows PATH 都要能还原，否则 CI 找不到 MSYS2 的 DLL。
def test_windows_path_helpers_restore_git_bash_and_drive_letter_paths():
    assert windows_native_path('/d/a/_temp/msys64/ucrt64/bin') == r'D:\a\_temp\msys64\ucrt64\bin'
    assert windows_path_entries(r'C:\hostedtoolcache\Python;D:\a\_temp\msys64\ucrt64\bin') == [
        r'C:\hostedtoolcache\Python',
        r'D:\a\_temp\msys64\ucrt64\bin',
    ]


# npm ci 之后如果还没有 Electron 包，打包必须明确失败，不能去复制空的 dist。
def test_ensure_electron_runtime_requires_npm_install(tmp_path):
    with pytest.raises(SystemExit, match='npm ci'):
        ensure_electron_runtime(tmp_path)


# setup-msys2 把安装根目录传进来时，要能在 ucrt64/bin 下找到 libass-9.dll。
def test_find_windows_libass_uses_msys2_location_prefix(tmp_path, monkeypatch):
    dll = tmp_path/'ucrt64'/'bin'/'libass-9.dll'
    dll.parent.mkdir(parents=True)
    dll.write_bytes(b'dll')
    monkeypatch.setenv('KANA_MSYS2_PREFIX', str(tmp_path))
    monkeypatch.delenv('MSYS2_PREFIX', raising=False)
    monkeypatch.delenv('MSYS2_LOCATION', raising=False)
    directory, library = find_windows_libass()
    assert library == dll
    assert directory == dll.parent


def test_macos_install_name_edits_precede_resigning(monkeypatch, tmp_path):
    import prepare_native as native

    library = tmp_path / "libgraphite2.3.dylib"
    commands = []
    monkeypatch.setattr(native, "macho_rpaths", lambda _: [])
    monkeypatch.setattr(native, "run_checked", commands.append)
    monkeypatch.setattr(native.subprocess, "run", lambda args, **kwargs: commands.append(args))
    native.rewrite_macos_library(library, ["/opt/homebrew/lib/libfoo.dylib"])
    assert all(command[0] == "install_name_tool" for command in commands[:-1])
    assert commands[0][1:3] == ["-id", "@loader_path/libgraphite2.3.dylib"]
    assert commands[-1] == ["codesign", "--force", "--sign", "-", str(library)]
