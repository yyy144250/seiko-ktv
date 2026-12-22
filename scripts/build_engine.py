"""Local development bundle. Not a signed/notarized public distribution."""
import os
import subprocess
import sys
import argparse
import importlib.util
import json
from pathlib import Path

from kana_engine.runtime import executable, executable_name, libass_path, resource_root
from version import synchronize
from build_metadata import worker_source_digest, sha256, source_commit


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--desktop',action='store_true');options=parser.parse_args()
    root = resource_root()
    version = synchronize(check=True)
    source_digest = worker_source_digest()
    env = os.environ.copy()
    env["PYINSTALLER_CONFIG_DIR"] = str(root/".local/pyinstaller")
    args = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--name", 'seiko-worker' if options.desktop else 'kana-engine',
        "--distpath", str(root/"dist"), "--workpath", str(root/"build/pyinstaller"), "--specpath", str(root/"build"),
        "--paths", str(root/"engine"), "--add-data", f"{root/'docs/contracts/project.schema.json'}:docs/contracts",
        "--add-data", f"{root/'resources/fonts'}:resources/fonts",
        "--collect-all", "fugashi", "--collect-all", "unidic_lite",
        "--add-binary", f"{executable('ffmpeg')}:native", "--add-binary", f"{executable('ffprobe')}:native",
        "--add-binary", f"{libass_path()}:native"]
    if options.desktop:
        args += ['--paths',str(root/'scripts'),'--add-data',f"{root/'docs/contracts/examples'}:docs/contracts/examples"]
        packages = ['stable_whisper','audio_separator','tiktoken','certifi']
        metadata = ['stable-ts','audio-separator']
        if sys.platform == 'darwin':
            packages += ['mlx','mlx_whisper']
            metadata += ['mlx-whisper','mlx']
        elif sys.platform == 'win32':
            packages += ['faster_whisper','ctranslate2']
            metadata += ['faster-whisper','ctranslate2']
        else:
            raise SystemExit(f'Unsupported desktop worker platform: {sys.platform}')
        for package in packages:
            args += ['--collect-all',package]
        args += ['--collect-data','whisper','--copy-metadata','openai-whisper']
        vision=Path(importlib.util.find_spec('torchvision').origin).parent
        for pattern in ('*.so','*.dll','*.pyd'):
            for library in vision.glob(pattern):
                args += ['--add-binary',f'{library}:torchvision']
        args += ['--collect-submodules','scipy','--collect-submodules','librosa']
        for name in metadata:
            args += ['--copy-metadata', name]
        # SciPy 1.18 moved these lazy imports from _lib to _external; older
        # PyInstaller hooks only know the previous path.
        for module in ('scipy._external.array_api_compat.numpy.fft','scipy._external.array_api_compat.numpy.linalg'):
            args += ['--hidden-import',module]
    args.append(str(root/('scripts/desktop_worker.py' if options.desktop else 'scripts/engine_entry.py')))
    subprocess.run(args, cwd=root, env=env, check=True)
    if options.desktop:
        if source_digest != worker_source_digest():
            raise RuntimeError('Worker sources changed during build; rebuild before packaging')
        worker=root/'dist/seiko-worker'
        (worker/'build.json').write_text(json.dumps({'version':version,'sourceDigest':source_digest,
            'sourceCommit':source_commit(),'executableSha256':sha256(worker/executable_name('seiko-worker')),
            'platform':sys.platform},indent=2)+'\n')


if __name__ == "__main__": main()
