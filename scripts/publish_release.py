"""Publish verified local artifacts as a GitHub prerelease; never replace a release.

命令：`python scripts/publish_release.py <directory> --repo owner/name --notes <notes.md>`

调用方：发布流水线与开发者。在 `assemble_release.py` 把 macOS 与 Windows
产物合并之后运行。Electron 不调用本脚本。当前实现要求同时具备
`seiko-<version>-macos-arm64.zip`、`.dmg` 和 `seiko-<version>-windows-x64.zip`。

输入：含总 `release.json`、`SHA256SUMS.txt` 和三个安装包的目录；GitHub 仓库名；
发行说明文件。工作区必须干净，本地 tag 与远程 tag 都必须指向当前 HEAD。
输出：成功时打印 GitHub Release URL。失败时若已创建 draft，会保留草稿供检查，
不会把不完整资产公开，也不会覆盖已有 Release。

网络：需要。通过已登录的 `gh` CLI 访问 GitHub API：创建 draft prerelease、上传资产、
核对远程 size 与 sha256 digest，最后把 draft 标为 prerelease 公开。
GitHub Actions 里使用工作流自带的 `GITHUB_TOKEN`，本地则使用已登录的 `gh`。

release checksums 在这里的用法：
1. 用本地文件重算 sha256，必须与 `release.json` 里记录的 bytes/sha256 一致。
2. 按同样规则重写期望的 `SHA256SUMS.txt`，必须与磁盘文件逐字节相同。
3. 上传后再读 GitHub 返回的 asset digest（`sha256:...`）和 size，防止传输损坏或传错文件。

为什么先 draft 再公开：`gh release create` 若发现该 tag 已有 Release 会失败，
因此不会替换历史版本。上传中断时留下的是草稿，用户看不到半成品下载。

Python 语法（本文件首次说明）：
- `re.fullmatch`：整个字符串必须匹配正则，用来限制 `owner/repo` 格式。
- `*map(str, files)`：把路径列表拆成多个命令行参数传给 `gh release upload`。
- 列表推导嵌套：`--paginate --slurp` 返回「页的列表」，再展平为 release 列表。
"""
import argparse
import json
import re
import subprocess
from pathlib import Path

from assemble_release import expected_assets
from build_metadata import ROOT, require_clean, source_commit, sha256
from version import synchronize


def gh(*args, capture=False):
    return subprocess.run(['gh', *args], cwd=ROOT, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def select_draft(releases, tag):
    matches=[release for release in releases if release['tag_name']==tag and release['draft']]
    if len(matches)!=1:raise ValueError('Expected one matching draft release')
    return matches[0]


def verify_release_directory(directory, version, commit):
    """核对合并后的发布目录，返回待上传文件列表。

    输入：directory 为 assemble 产物目录；version / commit 为当前仓库状态。
    输出：安装包、release.json、SHA256SUMS.txt 的路径列表。
    失败：manifest、文件摘要或校验清单不一致时抛 `ValueError`。
    """
    directory=Path(directory)
    manifest=json.loads((directory/'release.json').read_text())
    tag='v'+version
    if manifest['sourceCommit']!=commit or manifest['version']!=version or manifest['tag']!=tag:
        raise ValueError('Release manifest must match the current committed version')
    if {asset['name'] for asset in manifest['assets']}!=expected_assets(version):
        raise ValueError('Unexpected release assets')
    files=[]
    for asset in manifest['assets']:
        file=directory/asset['name']
        if file.stat().st_size!=asset['bytes'] or sha256(file)!=asset['sha256']:
            raise ValueError(f'Artifact verification failed: {file.name}')
        files.append(file)
    files.append(directory/'release.json')
    expected_checksums=''.join(f'{sha256(file)}  {file.name}\n' for file in files)
    if (directory/'SHA256SUMS.txt').read_text()!=expected_checksums:raise ValueError('Checksum list differs')
    files.append(directory/'SHA256SUMS.txt')
    return files


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory',type=Path)
    parser.add_argument('--repo',required=True)
    parser.add_argument('--notes',type=Path,required=True)
    args=parser.parse_args()
    if not re.fullmatch(r'[\w.-]+/[\w.-]+',args.repo):raise ValueError('Expected owner/repository')
    require_clean();version=synchronize(check=True);tag='v'+version
    directory=args.directory.resolve()
    commit=source_commit()
    files=verify_release_directory(directory, version, commit)
    local_tag=subprocess.check_output(['git','rev-parse',tag+'^{commit}'],cwd=ROOT,text=True).strip()
    remote=json.loads(gh('api',f'repos/{args.repo}/commits/{tag}',capture=True))['sha']
    if local_tag!=commit or remote!=commit:raise ValueError('Push the version tag to the matching source commit first')
    notes=args.notes.resolve()
    if not notes.is_file():raise ValueError('Release notes file missing')
    # Creation fails if the tag already has a release. Interrupted uploads leave
    # a draft to inspect, not an incomplete public download or replaced build.
    gh('release','create',tag,'--repo',args.repo,'--verify-tag','--draft','--prerelease',
       '--title',f'seiko {tag} · macOS Apple Silicon 与 Windows x64 开发版','--notes-file',str(notes))
    gh('release','upload',tag,*map(str,files),'--repo',args.repo)
    # GitHub's tag endpoint can return 404 for an existing draft; resolve the
    # newly created draft through the authenticated release list instead.
    pages=json.loads(gh('api',f'repos/{args.repo}/releases?per_page=100','--paginate','--slurp',capture=True))
    draft=select_draft([release for page in pages for release in page],tag)
    release=json.loads(gh('api',f'repos/{args.repo}/releases/{draft["id"]}',capture=True))
    uploaded={asset['name']:asset for asset in release['assets']}
    if set(uploaded)!={file.name for file in files}:raise ValueError('Unexpected remote asset list; draft retained')
    for file in files:
        asset=uploaded[file.name]
        if asset['state']!='uploaded' or asset['size']!=file.stat().st_size or asset.get('digest')!='sha256:'+sha256(file):
            raise ValueError(f'Remote checksum/size mismatch: {file.name}; draft retained')
    gh('release','edit',tag,'--repo',args.repo,'--draft=false','--prerelease','--latest=false')
    print(f'https://github.com/{args.repo}/releases/tag/{tag}')


if __name__=='__main__':main()
