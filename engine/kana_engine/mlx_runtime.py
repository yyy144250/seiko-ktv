"""Probe Metal out of process: MLX can abort inside the native module import."""
from functools import lru_cache
from importlib.metadata import distribution, PackageNotFoundError
import json
import os
import platform
import re
import subprocess
import sys


def compatible_wheel(metadata, macos):
    targets = [int(t) for t in re.findall(r"^Tag: .*?-macosx_(\d+)_\d+_arm64$", metadata, re.M)]
    return not targets or min(targets) <= macos


def probe():
    import mlx.core as mx
    if not mx.metal.is_available():
        raise RuntimeError("无可用的 Metal 设备")
    mx.set_default_device(mx.gpu)
    # Import alone won't load Metal kernels. Trigger a copy, cast, matmul and sync.
    x = mx.array([[1., 2.], [3., 4.]], dtype=mx.float32).astype(mx.float16)
    result = (x @ x.T).astype(mx.float32)
    mx.eval(result)
    if result.tolist() != [[5., 11.], [11., 25.]]:
        raise RuntimeError("Metal 试算异常")


def gpu_ready():
    if sys.platform != "darwin":
        return False
    try:
        metadata = distribution("mlx-metal").read_text("WHEEL") or ""
        if not compatible_wheel(metadata, int(platform.mac_ver()[0].split(".")[0])):
            return False
    except (PackageNotFoundError, ValueError):
        pass  # Custom builds still need to pass the compute test.
    command = ([sys.executable, "check_mlx.py", "--probe"] if getattr(sys, "frozen", False)
               else [sys.executable, "-m", "kana_engine.mlx_runtime"])
    try:
        return subprocess.run(command, timeout=30, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


@lru_cache(maxsize=1)
def mlx_device():
    forced = os.environ.get("SEIKO_MLX_DEVICE") == "cpu"
    if not forced and gpu_ready():
        return {"device": "gpu"}
    reason = "已指定 CPU" if forced else "Metal 不可用，已切换到 CPU"
    print(json.dumps({"progress": {"message": reason + "，处理时间可能较长"}}),
          file=sys.stderr, flush=True)
    return {"device": "cpu", "fallback": reason}


if __name__ == "__main__":
    probe()
