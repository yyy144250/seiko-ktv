"""Audio-only Japanese ASR spike; no video frames, lyrics or prompt input.

命令：`python scripts/transcribe_local.py <audio> <output_dir> [--model ID] [--cache DIR] [--download-model] [--trim-quiet-edges]`
打包后：`seiko-worker transcribe_local.py ...`

调用方：Electron 在用户选择「从音频听写歌词」时调用（`main.mjs`）。
开发者也可以对一段音频做 ASR 实验。

输入：音频路径；输出目录必须尚不存在。模型默认读 `$KANA_MODEL_DIR/asr` 或 `.local/models/asr`。
输出目录内：`raw-model.json`（模型原始结果）、`raw.json`（若裁边则把时间加回原时间轴）、
`candidates.json`、`lyrics.txt`、可选 `draft.srt`、`report.json`；stdout 打印 report。

网络：默认不下载。只有显式 `--download-model` 才允许首次拉取模型；推理始终在本地。
Electron 调用时不传该开关，因此桌面听写要求模型已安装。

本任务只把 PCM 交给模型：不读视频画面、不读已有歌词、不把文件名当 prompt。

Python 语法（本文件首次说明）：
- `divmod(a, b)`：同时得到商和余数，用来把毫秒拆成时:分:秒。
- `np.frombuffer(..., dtype="<f4")`：把 ffmpeg 吐出的小端 float32 字节看成数组。
- f-string `f"{hours:02}"`：格式化字符串，`:02` 表示至少两位、不足补零。
"""
import argparse
import json
import os
from pathlib import Path
import time

import numpy as np

from kana_engine.asr import resolve_model_path, runtime_report, transcribe_pcm, transcription_options
from kana_engine.asr_cache import cache_identity, cached_transcription
from kana_engine.models import DEFAULT_ASR_MODEL, asr_backend
from kana_engine.project import digest
from kana_engine.runtime import executable, run


def srt_time(seconds):
    milliseconds = round(seconds * 1000)
    seconds, milliseconds = divmod(milliseconds, 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02},{milliseconds:03}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--model", default=DEFAULT_ASR_MODEL)
    parser.add_argument("--cache", type=Path, default=Path(os.environ.get('KANA_MODEL_DIR','.local/models'))/'asr')
    parser.add_argument("--download-model", action="store_true", help="Allow initial model download; inference stays local")
    parser.add_argument("--trim-quiet-edges", action="store_true", help="Experimental: trim only quiet outer edges using audio RMS, retain timeline offsets")
    parser.add_argument("--coarse-cache", type=Path, help="Project-local raw ASR cache, requires --video-sha256")
    parser.add_argument("--video-sha256")
    args = parser.parse_args()
    if bool(args.coarse_cache) != bool(args.video_sha256):
        parser.error("Use --coarse-cache and --video-sha256 together")
    if not args.audio.is_file():
        parser.error("Audio input does not exist")
    args.output.mkdir(parents=True, exist_ok=False)
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    os.environ.setdefault("HF_HOME", str(args.cache.resolve()))

    started = time.monotonic()
    local_model = resolve_model_path(args.model, args.cache, download=args.download_model)
    manifest = {p.name: digest(p) for p in local_model.iterdir() if p.is_file()}
    prepared = time.monotonic()
    # Decode only the first audio track. The inference API receives a PCM array,
    # so neither source filename, visual text nor previous lyrics reach Whisper.
    raw = run([executable("ffmpeg"), "-v", "error", "-nostdin", "-i", str(args.audio.resolve()),
               "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])
    pcm = np.frombuffer(raw, dtype="<f4").copy()
    if not len(pcm) or not np.isfinite(pcm).all():
        raise ValueError("Audio is empty or contains non-finite samples")
    source_samples = len(pcm)
    offset_samples = 0
    trim = None
    if args.trim_quiet_edges:
        # This is a recorded, opt-in heuristic, not speech/singing detection.
        # Preserve all internal gaps; keep 1 second of padding at both edges.
        block = 1600
        rms = np.array([np.sqrt(np.mean(pcm[i:i+block]**2)) for i in range(0, len(pcm), block)])
        active = np.flatnonzero(rms > 10**(-45/20))
        if not len(active):
            raise ValueError("No audio above the experimental edge threshold; keep original audio for review")
        offset_samples = max(0, int(active[0])*block - 16000)
        end_sample = min(len(pcm), (int(active[-1])+1)*block + 16000)
        pcm = pcm[offset_samples:end_sample]
        trim = {"method": "outer-rms-only", "thresholdDbfs": -45, "blockMs": 100,
                "paddingSeconds": 1, "startSample": offset_samples, "endSample": end_sample,
                "internalGapsPreserved": True}
    inference_started = time.monotonic()
    audio_hash = digest(args.audio)
    cache_report = None
    if args.coarse_cache:
        options = transcription_options(asr_backend())
        runtime = runtime_report()
        if runtime["provider"] == "openai-whisper":
            options["fp16"] = False
        identity = cache_identity(args.video_sha256, audio_hash, args.model, local_model.name,
                                  manifest, runtime, options, trim)
        result, cache_report = cached_transcription(
            args.coarse_cache, identity, lambda: transcribe_pcm(pcm, local_model)[0])
    else:
        result, options = transcribe_pcm(pcm, local_model)
    finished = time.monotonic()
    (args.output / "raw-model.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if offset_samples:
        # 裁掉开头后，模型时间是相对裁切后音频的；加回 offset 才回到原文件时间轴。
        for segment in result["segments"]:
            segment["start"] += offset_samples/16000
            segment["end"] += offset_samples/16000
            for word in segment.get("words", []):
                word["start"] += offset_samples/16000
                word["end"] += offset_samples/16000
    (args.output / "raw.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    duration = source_samples / 16000
    candidates = []
    for segment in result["segments"]:
        start, end = float(segment["start"]), float(segment["end"])
        issues = ["asr-text-needs-review", "asr-timing-not-forced-alignment"]
        if not 0 <= start < end <= duration:
            issues.append("invalid-time-range")
        if segment.get("avg_logprob", 0) < -1:
            issues.append("low-model-logprob")
        if segment.get("no_speech_prob", 0) > .6:
            issues.append("possible-non-vocal-text")
        candidates.append({"id": f"asr-{segment['id']}", "surface": segment["text"].strip(),
                           "startUs": round(start*1e6), "endUs": round(end*1e6),
                           "source": "asr", "confirmed": False, "issues": issues,
                           "words": [{"text": word.get("word", ""), "startUs": round(word["start"]*1e6),
                                      "endUs": round(word["end"]*1e6), "probability": word.get("probability")}
                                     for word in segment.get("words", [])],
                           "scores": {key: segment.get(key) for key in ("avg_logprob", "no_speech_prob", "compression_ratio")}})
    (args.output / "candidates.json").write_text(json.dumps(candidates, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (args.output / "lyrics.txt").write_text("\n".join(c["surface"] for c in candidates) + "\n", encoding="utf-8")
    # Keep raw results regardless of invalid model timing. Do not silently
    # repair or omit invalid segments when producing an exportable sidecar.
    valid_times = all("invalid-time-range" not in c["issues"] for c in candidates)
    if valid_times:
        (args.output / "draft.srt").write_text("\n\n".join(
            f"{i+1}\n{srt_time(c['startUs']/1e6)} --> {srt_time(c['endUs']/1e6)}\n{c['surface']}"
            for i, c in enumerate(candidates)) + "\n", encoding="utf-8")
    report = {**runtime_report(),
              "model": args.model, "modelRevision": local_model.name, "modelFiles": manifest,
              "inputSha256": audio_hash, "durationSeconds": duration,
              "pcmSampleRate": 16000, "pcmSamples": source_samples,
              "inferenceSamples": len(pcm), "edgeTrim": trim,
              "modelPreparationSeconds": prepared-started,
              "inferenceSeconds": finished-inference_started,
              "options": options, "segments": len(candidates),
              "srtWritten": valid_times, "frameOrLyricInput": False,
              "status": "unreviewed-draft"}
    if cache_report:
        report["coarseCache"] = cache_report
        report["videoSha256"] = args.video_sha256
    if result.get("device", {}).get("fallback"):
        report["fallback"] = result["device"]["fallback"]
    (args.output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
