"""ASR and alignment backends. Callers stay independent of MLX or faster-whisper."""
from __future__ import annotations

from importlib.metadata import version
from pathlib import Path

from .models import asr_backend, asr_download_patterns, asr_model_installed, asr_repo, resolve_asr_model


def resolve_model_path(model, cache, download=False):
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
    try:
        return asr_model_installed(resolve_model_path(model, cache, download=False))
    except Exception:
        return False


def _cuda_available():
    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def faster_whisper_device():
    if _cuda_available():
        return {"device": "cuda", "compute_type": "float16", "fallback": None}
    return {"device": "cpu", "compute_type": "int8", "fallback": "未检测到可用的 NVIDIA CUDA，已改用 CPU"}


def transcribe_pcm(pcm, model_path):
    backend = asr_backend()
    if backend == "mlx":
        from mlx_whisper import transcribe
        options = {"language": "ja", "task": "transcribe", "condition_on_previous_text": False,
                   "initial_prompt": None, "word_timestamps": True, "temperature": 0.0,
                   "fp16": True, "verbose": False}
        return transcribe(pcm, path_or_hf_repo=str(model_path), **options), options
    from faster_whisper import WhisperModel
    device = faster_whisper_device()
    options = {"language": "ja", "task": "transcribe", "condition_on_previous_text": False,
               "initial_prompt": None, "word_timestamps": True, "temperature": 0.0, "vad_filter": False}
    try:
        model = WhisperModel(str(model_path), device=device["device"], compute_type=device["compute_type"], local_files_only=True)
    except Exception:
        if device["device"] != "cuda":
            raise
        device = {"device": "cpu", "compute_type": "int8", "fallback": "CUDA 加载失败，已改用 CPU"}
        model = WhisperModel(str(model_path), device="cpu", compute_type="int8", local_files_only=True)
    segments, info = model.transcribe(pcm, **options)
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
    backend = asr_backend()
    if backend == "mlx":
        import mlx.core as mx
        import stable_whisper
        return stable_whisper.load_mlx_whisper(str(model_path), dtype=mx.float16), {"device": str(mx.default_device())}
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
    backend = asr_backend()
    if backend == "mlx":
        import mlx.core as mx
        return {"provider": "mlx-whisper", "providerVersion": version("mlx-whisper"),
                "mlxVersion": version("mlx"), "device": str(mx.default_device()),
                "peakMemoryBytes": mx.get_peak_memory()}
    device = faster_whisper_device()
    report = {"provider": "faster-whisper", "providerVersion": version("faster-whisper"),
              "device": device["device"], "computeType": device["compute_type"]}
    if device["fallback"]:
        report["fallback"] = device["fallback"]
    return report


def alignment_provider():
    return "stable-ts-mlx" if asr_backend() == "mlx" else "stable-ts-faster-whisper"
