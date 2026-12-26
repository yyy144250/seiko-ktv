"""Test packaged inference dependencies on the release host without downloading weights."""
import json
import sys
from kana_engine.mlx_runtime import mlx_device, probe


def main():
    if sys.argv[1:] == ["--probe"]:
        probe()
        return
    device = mlx_device()
    if device["device"] == "cpu":
        import torch
        import whisper
        from safetensors import safe_open
        if (torch.tensor([1., 2.]) ** 2).sum().item() != 5:
            raise RuntimeError("CPU 试算异常")
    print(json.dumps(device))


if __name__ == "__main__":
    main()
