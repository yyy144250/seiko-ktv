import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from version import synchronize, release_version
from build_metadata import worker_source_digest, verify_worker, sha256
from publish_release import select_draft
from package_desktop import install_app_icon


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


def test_release_lookup_selects_only_the_exact_draft_tag():
    releases=[{'id':1,'tag_name':'v0.1.0','draft':False},
              {'id':2,'tag_name':'v0.2.0','draft':True},
              {'id':3,'tag_name':'v0.1.0','draft':True}]
    assert select_draft(releases,'v0.1.0')['id']==3
    with pytest.raises(ValueError):select_draft(releases,'v0.3.0')
    with pytest.raises(ValueError):select_draft(releases+[releases[-1]],'v0.1.0')
