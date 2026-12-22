"""Platform-neutral ASR catalog. UI and jobs use logical IDs; backends resolve repos."""
from __future__ import annotations

import platform
import sys
from pathlib import Path

SEPARATOR_MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx"

# Logical IDs stay stable across platforms. Legacy MLX repo IDs remain accepted
# so existing Mac projects and saved generation options keep working.
ASR_MODELS = (
    {
        "id": "whisper-large-v3-turbo",
        "name": "Whisper large-v3-turbo",
        "aliases": ("mlx-community/whisper-large-v3-turbo",),
        "repos": {
            "mlx": "mlx-community/whisper-large-v3-turbo",
            "faster-whisper": "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        },
    },
    {
        "id": "whisper-large-v3",
        "name": "Whisper large-v3",
        "aliases": ("mlx-community/whisper-large-v3-mlx",),
        "repos": {
            "mlx": "mlx-community/whisper-large-v3-mlx",
            "faster-whisper": "Systran/faster-whisper-large-v3",
        },
    },
)

DEFAULT_ASR_MODEL = ASR_MODELS[0]["id"]

_MLX_FILES = ("config.json", "weights.safetensors", "weights.npz")
_FASTER_WHISPER_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt", "vocabulary.json", "preprocessor_config.json")


def asr_backend(system=None, machine=None):
    system = sys.platform if system is None else system
    machine = platform.machine() if machine is None else machine
    if system == "darwin" and machine == "arm64":
        return "mlx"
    if system == "win32" and machine.lower() in {"amd64", "x86_64"}:
        return "faster-whisper"
    raise ValueError(f"当前平台尚未接入本地听写和对齐：{system}/{machine}")


def resolve_asr_model(model_id):
    for model in ASR_MODELS:
        if model_id == model["id"] or model_id in model["aliases"] or model_id in model["repos"].values():
            return model
    raise ValueError("未知本地模型")


def asr_model_ids():
    ids = []
    for model in ASR_MODELS:
        ids.append(model["id"])
        ids.extend(model["aliases"])
        ids.extend(model["repos"].values())
    return tuple(dict.fromkeys(ids))


def asr_repo(model_id, backend=None):
    backend = asr_backend() if backend is None else backend
    return resolve_asr_model(model_id)["repos"][backend]


def asr_download_patterns(backend=None):
    backend = asr_backend() if backend is None else backend
    return list(_MLX_FILES if backend == "mlx" else _FASTER_WHISPER_FILES)


def asr_model_installed(folder, backend=None):
    backend = asr_backend() if backend is None else backend
    folder = Path(folder)
    if not (folder / "config.json").is_file():
        return False
    if backend == "mlx":
        return any((folder / name).is_file() for name in ("weights.safetensors", "weights.npz"))
    return (folder / "model.bin").is_file()


def public_asr_models():
    return [{"id": model["id"], "name": model["name"], "kind": "asr"} for model in ASR_MODELS]
