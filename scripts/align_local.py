"""Align known text with local audio, retaining line IDs and original text.

命令：`python scripts/align_local.py <audio> <lyrics> <output_dir> [--model ID] [--cache DIR] [--asr-windows | --lrc-windows | --locate-imported ASR_JSON]`
打包后：`seiko-worker align_local.py ...`；`refine_line.py` 也会在同一进程内调用本模块的 `main()`。

调用方：
- Electron 生成流程（`generation.mjs`）在已有歌词文本后做整曲对齐。
- `refine_line.py` 对用户划定的时间窗口做单句局部对齐。
- 开发者可对 TXT 或 ASR/来源 JSON 做对齐实验。

输入：音频；歌词为 TXT（一行一句）或 JSON（数组，或带 `lines` / `candidate.lines`）；
输出目录必须尚不存在。模型必须已在本地（`download=False`）。
输出：`raw.json`、成功时 `candidates.json`、`report.json`；stdout 打印 report。
对齐失败时仍写 report，不在这里改歌词正文。

网络：不需要。`resolve_model_path(..., download=False)`，缺模型即失败。

Python 语法（本文件首次说明）：
- `isinstance(data, list)`：运行时判断对象类型。
- `data.get("lines", default)`：dict 没有该键时返回默认值，避免 KeyError。
- `**options`：把 dict 拆成关键字参数传给函数。
"""
import argparse
from importlib.metadata import version
import json
import os
from pathlib import Path
import time

import numpy as np

from kana_engine.alignment import map_aligned_lines
from kana_engine import vocal_location
from kana_engine.alignment_quality import needs_local_check
from kana_engine.asr import alignment_provider, load_aligner, resolve_model_path
from kana_engine.errors import EngineError
from kana_engine.lyrics_matching import match_lyrics
from kana_engine.models import DEFAULT_ASR_MODEL
from kana_engine.smart_alignment import ALIGN_OPTIONS, WINDOW_OPTIONS, smart_align, smart_candidates
from kana_engine.project import digest
from kana_engine.runtime import executable, run


def diagnose_windows(lines, candidates_path, duration_us, output):
    """Keep rough windows separate from alignment output, including on failure."""
    try:
        if not candidates_path.is_file():
            return {"status": "fallback", "reason": "missing-candidates"}
        candidates = json.loads(candidates_path.read_text(encoding="utf-8"))
        report = match_lyrics(lines, candidates, duration_us)
        (output / "matches.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        status = ({"status": "fallback", "reason": "no-matched-windows"}
                  if report["unmatched"] == len(lines) else {"status": "diagnostic"})
        return {**status, "unmatched": report["unmatched"],
                "rejected": len(report["rejectedSegments"]),
                "skipped": len(report["skippedSegmentIds"])}
    except (ValueError, TypeError, KeyError, OSError, AttributeError, RuntimeError, ArithmeticError) as exc:
        return {"status": "fallback", "reason": type(exc).__name__}


def decode_audio(audio):
    source = ["-i", str(audio.resolve()), "-map", "0:a:0"]
    # A direct MV (including a reference mix for reading checks) must have
    # the same origin and end as the normalized stems, even with AAC padding.
    if audio.suffix.lower() in {".mp4", ".mov", ".m4v"}:
        from kana_engine.media import inspect_video, timeline_audio_filter

        timeline, _ = inspect_video(audio)
        source = ["-copyts", *source, "-af", timeline_audio_filter(timeline)]
    raw = run([executable("ffmpeg"), "-v", "error", "-nostdin", *source,
               "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])
    pcm = np.frombuffer(raw, dtype="<f4").copy()
    if not len(pcm) or not np.isfinite(pcm).all():
        raise ValueError("Invalid input audio")
    return pcm


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    parser.add_argument("lyrics", type=Path, help="TXT or ASR/source JSON candidate")
    parser.add_argument("output", type=Path)
    parser.add_argument("--model", default=DEFAULT_ASR_MODEL)
    parser.add_argument("--cache", type=Path, default=Path(os.environ.get('KANA_MODEL_DIR','.local/models'))/'asr')
    parser.add_argument("--separated-vocals", action="store_true", help="Check gaps on a verified vocal stem")
    parser.add_argument("--locate-imported", type=Path, help="Blind ASR candidates for whole-song location of imported cues")
    parser.add_argument("--lrc-windows", action="store_true", help="Refine non-overlapping LRC intervals and trim silent edges")
    parser.add_argument("--asr-windows", action="store_true", help="Constrain each line to its ASR audio window; not standalone global alignment")
    parser.add_argument("--coarse-candidates", type=Path, help="Compare ASR windows, keep global timing unchanged")
    parser.add_argument("--smart", action="store_true", help="Experimental segmented alignment with local retries")
    parser.add_argument("--recover-from", type=Path, help="Retry only drifted occurrences from a global raw.json")
    parser.add_argument("--alternate-audio", type=Path)
    args = parser.parse_args()
    if args.locate_imported and (args.coarse_candidates or args.asr_windows or args.lrc_windows):
        parser.error("Imported location requires its own ASR candidates")
    if args.smart and not args.coarse_candidates:
        parser.error("--smart requires --coarse-candidates")
    if args.recover_from and (args.smart or not args.coarse_candidates):
        parser.error("--recover-from requires --coarse-candidates without --smart")
    if args.lrc_windows:
        args.asr_windows = True
    if args.coarse_candidates and args.asr_windows:
        parser.error("Diagnostics require global alignment")
    args.output.mkdir(parents=True, exist_ok=False)
    if args.lyrics.suffix == ".json":
        data = json.loads(args.lyrics.read_text(encoding="utf-8"))
        lines = data if isinstance(data, list) else data.get("lines", data.get("candidate", {}).get("lines"))
        if not isinstance(lines, list):
            raise ValueError("Expected lyric candidate lines")
        lines = [dict(line) for line in lines]
    else:
        lines = [{"id": f"line-{i}", "surface": text.strip()} for i, text in enumerate(args.lyrics.read_text(encoding="utf-8").splitlines()) if text.strip()]
    if not lines or any(not line["surface"].strip() or "\n" in line["surface"] for line in lines):
        raise ValueError("Expected non-empty single-line lyric occurrences")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("HF_HOME", str(args.cache.resolve()))
    model_path = resolve_model_path(args.model, args.cache, download=False)
    pcm = decode_audio(args.audio)
    diagnostic = None
    if args.coarse_candidates:
        diagnostic = diagnose_windows(lines, args.coarse_candidates, round(len(pcm)/16000*1e6), args.output)
    started = time.monotonic()
    model, device = load_aligner(model_path)
    # A singing spike: avoid default 3-second word cap and speech VAD trimming.
    # 演唱对齐不能套用语音识别的默认：单词最长 3 秒、VAD 静音裁剪都会切坏长音。
    options = ALIGN_OPTIONS
    trace = None
    located = None
    if args.locate_imported:
        heard = json.loads(args.locate_imported.read_text(encoding="utf-8"))
        matches = vocal_location.plan_locations(lines, heard, len(pcm)*1_000_000//16000)
        (args.output/"matches.json").write_text(json.dumps(matches, ensure_ascii=False), encoding="utf-8")
        options = vocal_location.OPTIONS
        data, located = vocal_location.align_located(model, pcm, lines, matches)
        if args.separated_vocals:
            vocal_location.check_vocal_gaps(pcm, lines, heard, located)
    elif args.recover_from:
        if diagnostic["status"] != "diagnostic":
            raise ValueError("No reliable windows for recovery")
        initial = json.loads(args.recover_from.read_text(encoding="utf-8"))["segments"]
        rows = json.loads((args.output/"matches.json").read_text(encoding="utf-8"))["lines"]
        segments, trace = smart_align(model, pcm, lines, rows, initial=initial)
        data = {"segments": segments}
    elif args.smart and (diagnostic["status"] == "diagnostic" or diagnostic.get("reason") == "no-matched-windows"):
        alternate = None
        if args.alternate_audio:
            try:
                other = decode_audio(args.alternate_audio)
                if abs(len(other)-len(pcm)) > 800:
                    raise ValueError("Alternate track duration mismatch")
                alternate = other
            except (RuntimeError, ValueError, OSError, EngineError) as error:
                diagnostic["alternateError"] = type(error).__name__
        rows = json.loads((args.output/"matches.json").read_text(encoding="utf-8"))["lines"]
        segments, trace = smart_align(model, pcm, lines, rows, alternate)
        data = {"segments": segments}
    elif args.asr_windows:
        windows = []
        previous = 0
        for line in lines:
            start, end = line.get("startUs"), line.get("endUs")
            # A container can outlast its decoded audio by a fraction of a second.
            if args.lrc_windows and type(end) is int:
                end = min(end, len(pcm)*1_000_000//16000)
            if type(start) is not int or type(end) is not int or not previous <= start < end <= len(pcm)/16000*1e6:
                raise ValueError("ASR windows require valid startUs/endUs on every line")
            previous = end
            windows.append({"text": line["surface"], "start": start/1e6, "end": end/1e6})
        options = dict(WINDOW_OPTIONS, suppress_silence=True) if args.lrc_windows else WINDOW_OPTIONS
        result = model.align_words(pcm, windows, language="ja", **options)
    else:
        result = model.align(pcm, "\n".join(line["surface"] for line in lines), language="ja", **options)
    elapsed = time.monotonic() - started
    if trace is None and located is None:
        if result is None:
            raise EngineError("ALIGNMENT_INCOMPLETE", "No alignment result")
        data = result.to_dict()
    (args.output/"raw.json").write_text(json.dumps(data, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
    report = {"provider": alignment_provider(), "providerVersion": version("stable-ts"),
              "device": device.get("device"), "computeType": device.get("compute_type"),
              "fallback": device.get("fallback"),
              "model": args.model, "modelRevision": model_path.name,
              "modelFiles": {p.name: digest(p) for p in model_path.iterdir() if p.is_file()},
              "audioSha256": digest(args.audio), "lyricsSha256": digest(args.lyrics),
              "durationUs": round(len(pcm)/16000*1e6), "seconds": elapsed,
              "options": options, "inputLines": len(lines), "outputSegments": sum(s is not None for s in data["segments"]),
              "audioAndTextOnly": True, "confirmed": False,
              "mode": "lrc-window-refinement" if args.lrc_windows else "asr-window-refinement" if args.asr_windows else "global-known-text"}
    if located is not None:
        report.update(mode="imported-vocal-location", located=sum("search" in c for c in located))
    if trace:
        (args.output/"attempts.json").write_text(json.dumps(trace, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
        report.update(mode=trace["mode"], attempts=len(trace["attempts"]), windowOptions=WINDOW_OPTIONS)
    if diagnostic:
        report["coarse"] = diagnostic
    try:
        mapper = smart_candidates if trace else map_aligned_lines
        candidates = located if located is not None else mapper(lines, data["segments"], report["durationUs"])
        if located is None and not trace and not args.asr_windows and not args.coarse_candidates:
            report["needsLocalCheck"] = needs_local_check(candidates)
        if trace:
            for candidate, issues in zip(candidates, trace["issues"], strict=True):
                candidate["issues"] = sorted(set(candidate["issues"] + issues))
            for attempt in trace["attempts"]:
                if attempt["kind"] == "window-recovery" and attempt.get("selected"):
                    lo, hi = attempt["target"]
                    for candidate in candidates[lo:hi]:
                        candidate["recovered"] = True
        if args.asr_windows:
            for candidate in candidates:
                candidate["issues"].append("imported-timing-needs-review" if args.lrc_windows else "depends-on-asr-window")
        (args.output/"candidates.json").write_text(json.dumps(candidates, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
        report["status"] = "failed-validation" if any(
            set(c["issues"]) & {"invalid-time-range", "overlapping-time-range"} for c in candidates
        ) else "needs-review"
        report["issueCounts"] = {issue: sum(issue in c["issues"] for c in candidates)
                                 for issue in sorted({v for c in candidates for v in c["issues"]})}
    except EngineError as exc:
        report.update(status="failed-validation", error={"code": exc.code, "message": str(exc)})
    (args.output/"report.json").write_text(json.dumps(report, indent=2)+"\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
