"""The optional Japanese singing checkpoint is installed separately from the worker."""
import os
from pathlib import Path
import shutil
import tempfile
from zipfile import ZipFile

from .project import digest

MODEL = "akm_ja_v001"
SHA256 = "f5276224ca689a0d63248794353f0c4626442c662e3897d31212d84104bd2d8b"
SIZE = 406082352
URL = f"https://github.com/ariikamusic/SOFA_Models/releases/download/{MODEL}/{MODEL}.zip"


def model_path(root):
    return root / "sofa" / (MODEL + ".ckpt")


def installed(root, *, verify=True):
    path = model_path(root)
    return (path.is_file() and not path.is_symlink() and path.stat().st_size == SIZE
            and (not verify or digest(path) == SHA256))


def install(root):
    import requests
    path = model_path(root)
    if installed(root):
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        archive, weights = Path(tmp) / "model.zip", Path(tmp) / "model.ckpt"
        with requests.get(URL, stream=True, timeout=(20, 90)) as response, archive.open("xb") as f:
            response.raise_for_status()
            for chunk in response.iter_content(1024 * 1024):
                if f.tell() + len(chunk) > SIZE:
                    raise ValueError("SOFA 下载文件过大")
                f.write(chunk)
        with ZipFile(archive) as z:
            member = z.getinfo(MODEL + "/model.ckpt")
            if member.file_size != SIZE:
                raise ValueError("SOFA 权重大小不符")
            with z.open(member) as src, weights.open("xb") as dst:
                shutil.copyfileobj(src, dst)
        if digest(weights) != SHA256:
            raise ValueError("SOFA 模型校验未通过")
        os.replace(weights, path)
