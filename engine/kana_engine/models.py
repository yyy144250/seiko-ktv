"""Platform-neutral ASR catalog. UI and jobs use logical IDs; backends resolve repos.

平台无关的 ASR 模型目录。UI 和任务只使用逻辑 ID；真正的 Hugging Face
仓库名由当前平台的 backend 解析。

Electron 通过 `python-runner.mjs` 启动 `scripts/manage_models.py`、
`scripts/transcribe_local.py`、`scripts/align_local.py`。这些脚本以及
`kana_engine.asr` 调用本模块的 `public_asr_models`、`resolve_asr_model`、
`asr_backend`、`asr_repo` 等函数。桌面端 `apps/desktop/shared/models.mjs`
也维护一份逻辑 ID 列表，必须与这里保持一致。

给 Go/Node 读者的概念：
- `from __future__ import annotations`：让类型注解延迟求值。本文件目前
  几乎不用注解，保留该导入不影响运行。
- 元组 `()` 是不可变序列，类似只读数组；字典 `{}` 类似 Map / object。
- `model_id in model["aliases"]`：`in` 检查成员是否存在。
- `tuple(dict.fromkeys(ids))`：用 dict 去重并保持首次出现顺序，再转回元组。
"""
from __future__ import annotations

import json
import platform
import sys
from pathlib import Path

SEPARATOR_MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx"

# Logical IDs stay stable across platforms. Legacy MLX repo IDs remain accepted
# so existing Mac projects and saved generation options keep working.
# 逻辑 ID 跨平台保持稳定。旧的 MLX 仓库 ID 仍被接受，这样已有 Mac 工程和
# 已保存的生成选项可以继续工作。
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
    """根据操作系统和 CPU 架构选择本地 ASR backend。

    输入：
    - system：平台名，默认 `sys.platform`（macOS 为 `"darwin"`，Windows
      为 `"win32"`）。
    - machine：架构名，默认 `platform.machine()`（Apple Silicon 为
      `"arm64"`，Windows x64 常见 `"AMD64"` / `"x86_64"`）。
    输出：`"mlx"`（仅 darwin + arm64）或 `"faster-whisper"`（win32 + x64）。
    失败：其它平台抛 `ValueError`，说明尚未接入本地听写和对齐。
    """
    system = sys.platform if system is None else system
    machine = platform.machine() if machine is None else machine
    if system == "darwin" and machine == "arm64":
        return "mlx"
    if system == "win32" and machine.lower() in {"amd64", "x86_64"}:
        return "faster-whisper"
    raise ValueError(f"当前平台尚未接入本地听写和对齐：{system}/{machine}")


def resolve_asr_model(model_id):
    """把逻辑 ID、旧别名或仓库名解析成目录中的模型记录。

    输入：model_id，例如 `"whisper-large-v3-turbo"`、
    `"mlx-community/whisper-large-v3-turbo"` 或某个 backend 的仓库名。
    输出：`ASR_MODELS` 中对应的字典（含 `id` / `name` / `aliases` / `repos`）。
    失败：无法匹配时抛 `ValueError("未知本地模型")`。
    """
    for model in ASR_MODELS:
        if model_id == model["id"] or model_id in model["aliases"] or model_id in model["repos"].values():
            return model
    raise ValueError("未知本地模型")


def asr_model_ids():
    """列出所有可接受的 ASR 模型标识，去重并保持目录顺序。

    输入：无。
    输出：元组，依次包含每个模型的逻辑 ID、aliases 和各 backend 仓库名。
    失败：无。
    """
    ids = []
    for model in ASR_MODELS:
        ids.append(model["id"])
        ids.extend(model["aliases"])
        ids.extend(model["repos"].values())
    return tuple(dict.fromkeys(ids))


def asr_repo(model_id, backend=None):
    """返回指定模型在某个 backend 上的 Hugging Face 仓库名。

    输入：
    - model_id：逻辑 ID、别名或仓库名。
    - backend：`"mlx"` 或 `"faster-whisper"`；默认调用 `asr_backend()`。
    输出：仓库名字符串。
    失败：未知模型抛 `ValueError`；当前平台不受支持时 `asr_backend` 也会抛。
    """
    backend = asr_backend() if backend is None else backend
    return resolve_asr_model(model_id)["repos"][backend]


def asr_download_patterns(backend=None):
    """返回下载该 backend 模型时允许拉取的文件名模式。

    输入：backend，默认 `asr_backend()`。
    输出：文件名列表。MLX 需要 config 与 weights；faster-whisper 需要
    `model.bin`、tokenizer 等。
    失败：平台不受支持时由 `asr_backend` 抛 `ValueError`。
    """
    backend = asr_backend() if backend is None else backend
    return list(_MLX_FILES if backend == "mlx" else _FASTER_WHISPER_FILES)


def _nonempty_file(path):
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _valid_json(path, expected=dict):
    """只做格式检查，不加载推理框架或将权重读入内存。"""
    if not _nonempty_file(path):
        return False
    try:
        with path.open(encoding="utf-8") as stream:
            data = json.load(stream)
        return isinstance(data, expected) and bool(data)
    except (OSError, ValueError, RecursionError):
        return False


def separator_model_installed(folder):
    """与 separate_local.py 的离线模式所需文件保持一致。"""
    folder = Path(folder)
    return _nonempty_file(folder / SEPARATOR_MODEL) and all(
        _valid_json(folder / name)
        for name in ("mdx_model_data.json", "vr_model_data.json", "download_checks.json")
    )


def asr_model_installed(folder, backend=None):
    """检查当前后端实际选用的权重与配置，兼容旧缓存里的可选词表格式。"""
    backend = asr_backend() if backend is None else backend
    folder = Path(folder)
    if not _valid_json(folder / "config.json"):
        return False
    if backend == "mlx":
        # mlx_whisper 仅在 safetensors 不存在时才回退到 npz。
        weights = folder / "weights.safetensors"
        return _nonempty_file(weights if weights.exists() else folder / "weights.npz")
    if backend != "faster-whisper" or not _nonempty_file(folder / "model.bin"):
        return False
    for name in ("tokenizer.json", "preprocessor_config.json", "vocabulary.json"):
        path = folder / name
        if path.exists() and not _valid_json(path, (dict, list) if name == "vocabulary.json" else dict):
            return False
    return True


def public_asr_models():
    """返回可展示给 UI 的 ASR 模型列表，不含仓库名和别名。

    输入：无。
    输出：字典列表，每项为 `{"id", "name", "kind": "asr"}`。
    `scripts/manage_models.py list` 会把它和分离模型一起打印给 Electron。
    失败：无。
    """
    return [{"id": model["id"], "name": model["name"], "kind": "asr"} for model in ASR_MODELS]
