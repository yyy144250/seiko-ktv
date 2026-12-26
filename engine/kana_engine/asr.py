"""ASR and alignment backends. Callers stay independent of MLX or faster-whisper.

ASR 与强制对齐的后端封装。调用方只依赖本模块，不必区分 MLX 或
faster-whisper。

Electron 通过 `python-runner.mjs` 启动：
- `scripts/manage_models.py`：`resolve_model_path` / `model_installed`
- `scripts/transcribe_local.py`：`transcribe_pcm` / `runtime_report`
- `scripts/align_local.py` 与 `scripts/refine_line.py`：`load_aligner` /
  `alignment_provider` / `resolve_model_path`

给 Go/Node 读者的概念：
- 函数内部的 `from mlx_whisper import transcribe` 是延迟导入：只有走到
  该分支才加载重依赖，避免未安装对应 backend 时整个模块无法 import。
- `**options` 把字典展开成关键字参数，类似 JS 的 `{...options}` 传参。
- `segment.words or []`：若 `words` 为假值（`None` 或空），改用空列表。
- 时间戳在本模块保持秒（float），由 `alignment.py` 再换成微秒。
"""
from __future__ import annotations

from importlib.metadata import version
from pathlib import Path

from .mlx_runtime import mlx_device
from .models import asr_backend, asr_download_patterns, asr_model_installed, asr_repo, resolve_asr_model


def resolve_model_path(model, cache, download=False):
    """把模型标识解析成本地目录；必要时从 Hugging Face 缓存或下载。

    输入：
    - model：已存在的本地目录，或逻辑 ID / 别名 / 仓库名。
    - cache：Hugging Face 缓存目录。
    - download：`False` 时只允许使用已缓存文件（`local_files_only=True`）；
      `True` 时允许联网下载。Electron 默认设 `HF_HUB_OFFLINE=1`，安装模型
      时才打开网络。
    输出：模型目录的 `pathlib.Path`。
    失败：未知模型由 `resolve_asr_model` 抛 `ValueError`；缓存缺失或下载
    失败时由 `huggingface_hub.snapshot_download` 抛出。
    """
    local = Path(model)
    if local.is_dir():
        return local
    resolve_asr_model(model)
    from huggingface_hub import snapshot_download
    return Path(snapshot_download(
        asr_repo(model),
        cache_dir=str(Path(cache).resolve()),
        allow_patterns=asr_download_patterns(),
        local_files_only=not download,
    ))


def model_installed(model, cache):
    """判断模型是否已在本地目录或缓存中就绪。

    输入：model 与 cache，含义同 `resolve_model_path`。
    输出：已安装为 `True`。解析失败、文件缺失或任何异常都视为 `False`，
    以便 `manage_models.py list` 在未安装时仍能列出状态。
    失败：本函数吞掉异常，不向外抛。
    """
    try:
        return asr_model_installed(resolve_model_path(model, cache, download=False))
    except Exception:
        return False


def _cuda_available():
    """探测 faster-whisper 所用的 CTranslate2 是否看到 CUDA 设备。

    输入：无。
    输出：CUDA 设备数大于 0 时为 `True`；导入失败或探测异常为 `False`。
    失败：本函数不抛异常。
    """
    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def faster_whisper_device():
    """选择 faster-whisper 的推理设备和计算精度。

    输入：无。
    输出：字典 `{"device", "compute_type", "fallback"}`。有 CUDA 时用
    `cuda` + `float16`，`fallback` 为 `None`；否则用 `cpu` + `int8`，
    并在 `fallback` 中写明改用 CPU 的原因。
    失败：无。CUDA 加载失败的二次回退发生在 `transcribe_pcm` /
    `load_aligner` 里。
    """
    if _cuda_available():
        return {"device": "cuda", "compute_type": "float16", "fallback": None}
    return {"device": "cpu", "compute_type": "int8", "fallback": "未检测到可用的 NVIDIA CUDA，已改用 CPU"}


def transcription_options(backend):
    options = {"language": "ja", "task": "transcribe", "condition_on_previous_text": False,
               "initial_prompt": None, "word_timestamps": True, "temperature": 0.0}
    if backend == "mlx":
        return {**options, "fp16": True, "verbose": False}
    return {**options, "vad_filter": False}


def transcribe_pcm(pcm, model_path):
    """对日语 PCM 音频做本地听写，并返回与 MLX 形状对齐的结果。

    输入：
    - pcm：16 kHz 单声道 float32 波形（numpy 数组），由
      `scripts/transcribe_local.py` 从 WAV 读入。
    - model_path：本地模型目录。
    输出：二元组 `(result, options)`。
    - result：含 `text`、`segments`（每段含秒级 `start`/`end` 和
      `words`）、`language`；faster-whisper 路径还带 `device`。
    - options：实际传给后端的听写参数，便于写入报告。
    时间单位是秒，不是微秒。
    失败：平台不受支持时 `asr_backend` 抛 `ValueError`；模型加载或推理
    失败时由后端抛出。CUDA 加载失败会改用 CPU 再试一次。
    """
    backend = asr_backend()
    options = transcription_options(backend)
    if backend == "mlx":
        if mlx_device()["device"] == "cpu":
            from .whisper_cpu import load_cpu
            options["fp16"] = False
            return load_cpu(model_path).transcribe(pcm, **options), options
        from mlx_whisper import transcribe
        return transcribe(pcm, path_or_hf_repo=str(model_path), **options), options
    from faster_whisper import WhisperModel
    device = faster_whisper_device()
    try:
        model = WhisperModel(str(model_path), device=device["device"], compute_type=device["compute_type"], local_files_only=True)
    except Exception:
        if device["device"] != "cuda":
            raise
        device = {"device": "cpu", "compute_type": "int8", "fallback": "CUDA 加载失败，已改用 CPU"}
        model = WhisperModel(str(model_path), device="cpu", compute_type="int8", local_files_only=True)
    segments, info = model.transcribe(pcm, **options)
    # 把 faster-whisper 的对象结果整理成与 MLX 听写相同的 dict 形状，
    # 这样 transcribe_local.py 不必按 backend 分支解析。
    result = {"text": "", "segments": [], "language": getattr(info, "language", "ja"), "device": device}
    texts = []
    for index, segment in enumerate(segments):
        words = [{"word": word.word, "start": word.start, "end": word.end, "probability": word.probability}
                 for word in (segment.words or [])]
        item = {"id": index, "text": segment.text, "start": segment.start, "end": segment.end,
                "avg_logprob": segment.avg_logprob, "no_speech_prob": segment.no_speech_prob,
                "compression_ratio": segment.compression_ratio, "words": words}
        result["segments"].append(item)
        texts.append(segment.text)
    result["text"] = "".join(texts)
    return result, options


def load_aligner(model_path):
    """加载 stable-ts 对齐器，供已知歌词与音频做强制对齐。

    输入：model_path，本地 Whisper 模型目录。
    输出：二元组 `(model, device_info)`。MLX 路径的 device_info 为
    `{"device": ...}`；faster-whisper 路径为 `faster_whisper_device()`
    的字典，CUDA 失败时会带 `fallback`。
    失败：平台不受支持或模型加载失败时抛出。CUDA 加载失败会改用 CPU。
    """
    backend = asr_backend()
    if backend == "mlx":
        device = mlx_device()
        import stable_whisper
        if device["device"] == "cpu":
            from .whisper_cpu import load_cpu
            model = load_cpu(model_path)
            stable_whisper.modify_model(model)
            return model, device.copy()
        import mlx.core as mx
        return stable_whisper.load_mlx_whisper(str(model_path), dtype=mx.float16), device.copy()
    import stable_whisper
    device = faster_whisper_device()
    try:
        model = stable_whisper.load_faster_whisper(str(model_path), device=device["device"], compute_type=device["compute_type"])
    except Exception:
        if device["device"] != "cuda":
            raise
        device = {"device": "cpu", "compute_type": "int8", "fallback": "CUDA 加载失败，已改用 CPU"}
        model = stable_whisper.load_faster_whisper(str(model_path), device="cpu", compute_type="int8")
    return model, device


def runtime_report():
    """收集当前 ASR 运行时信息，写入听写报告。

    输入：无。
    输出：字典。MLX 含 provider / 版本 / device / `peakMemoryBytes`；
    faster-whisper 含 provider / 版本 / device / `computeType`，若发生
    CPU 回退则带 `fallback`。
    失败：平台不受支持或依赖缺失时抛出。
    """
    backend = asr_backend()
    if backend == "mlx":
        if mlx_device()["device"] == "cpu":
            return {"provider": "openai-whisper", "providerVersion": version("openai-whisper"), **mlx_device()}
        import mlx.core as mx
        return {"provider": "mlx-whisper", "providerVersion": version("mlx-whisper"),
                "mlxVersion": version("mlx"), **mlx_device(),
                "peakMemoryBytes": mx.get_peak_memory()}
    device = faster_whisper_device()
    report = {"provider": "faster-whisper", "providerVersion": version("faster-whisper"),
              "device": device["device"], "computeType": device["compute_type"]}
    if device["fallback"]:
        report["fallback"] = device["fallback"]
    return report


def alignment_provider():
    """返回写入对齐报告的 provider 名称。

    输入：无。
    输出：区分 MLX、Mac CPU 回退和 faster-whisper。
    失败：平台不受支持时由 `asr_backend` 抛 `ValueError`。
    """
    if asr_backend() == "mlx" and mlx_device()["device"] == "cpu":
        return "stable-ts-whisper-cpu"
    return "stable-ts-mlx" if asr_backend() == "mlx" else "stable-ts-faster-whisper"
