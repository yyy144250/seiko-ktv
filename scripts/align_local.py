"""Align known text with local audio, retaining line IDs and original text."""
import argparse
from importlib.metadata import version
import json
import os
from pathlib import Path
import time

import numpy as np

from kana_engine.alignment import map_aligned_lines
from kana_engine.asr import alignment_provider, load_aligner, resolve_model_path
from kana_engine.errors import EngineError
from kana_engine.models import DEFAULT_ASR_MODEL
from kana_engine.project import digest
from kana_engine.runtime import executable, run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    parser.add_argument("lyrics", type=Path, help="TXT or ASR/source JSON candidate")
    parser.add_argument("output", type=Path)
    parser.add_argument("--model", default=DEFAULT_ASR_MODEL)
    parser.add_argument("--cache", type=Path, default=Path(os.environ.get('KANA_MODEL_DIR','.local/models'))/'asr')
    parser.add_argument("--asr-windows", action="store_true", help="Constrain each line to its ASR audio window; not standalone global alignment")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    if args.lyrics.suffix == ".json":
        data = json.loads(args.lyrics.read_text())
        lines = data if isinstance(data, list) else data.get("lines", data.get("candidate", {}).get("lines"))
        if not isinstance(lines, list):
            raise ValueError("Expected lyric candidate lines")
        lines = [dict(line) for line in lines]
    else:
        lines = [{"id": f"line-{i}", "surface": text.strip()} for i, text in enumerate(args.lyrics.read_text().splitlines()) if text.strip()]
    if not lines or any(not line["surface"].strip() or "\n" in line["surface"] for line in lines):
        raise ValueError("Expected non-empty single-line lyric occurrences")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("HF_HOME", str(args.cache.resolve()))
    model_path = resolve_model_path(args.model, args.cache, download=False)
    raw = run([executable("ffmpeg"), "-v", "error", "-nostdin", "-i", str(args.audio.resolve()),
               "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])
    pcm = np.frombuffer(raw, dtype="<f4").copy()
    if not len(pcm) or not np.isfinite(pcm).all():
        raise ValueError("Invalid input audio")
    started = time.monotonic()
    model, device = load_aligner(model_path)
    # A singing spike: avoid default 3-second word cap and speech VAD trimming.
    options = {"original_split": True, "regroup": False, "remove_instant_words": False,
               "max_word_dur": None, "word_dur_factor": None, "nonspeech_skip": None,
               "suppress_silence": False, "vad": False, "verbose": False}
    if args.asr_windows:
        windows = []
        for line in lines:
            start, end = line.get("startUs"), line.get("endUs")
            if start is None or end is None or not 0 <= start < end <= len(pcm)/16000*1e6:
                raise ValueError("ASR windows require valid startUs/endUs on every line")
            windows.append({"text": line["surface"], "start": start/1e6, "end": end/1e6})
        options = {"regroup": False, "suppress_silence": False, "vad": False,
                   "verbose": False, "normalize_text": False}
        result = model.align_words(pcm, windows, language="ja", **options)
    else:
        result = model.align(pcm, "\n".join(line["surface"] for line in lines), language="ja", **options)
    elapsed = time.monotonic() - started
    if result is None:
        raise EngineError("ALIGNMENT_INCOMPLETE", "No alignment result")
    data = result.to_dict()
    (args.output/"raw.json").write_text(json.dumps(data, ensure_ascii=False, indent=2)+"\n")
    report = {"provider": alignment_provider(), "providerVersion": version("stable-ts"),
              "device": device.get("device"), "computeType": device.get("compute_type"),
              "fallback": device.get("fallback"),
              "model": args.model, "modelRevision": model_path.name,
              "modelFiles": {p.name: digest(p) for p in model_path.iterdir() if p.is_file()},
              "audioSha256": digest(args.audio), "lyricsSha256": digest(args.lyrics),
              "durationUs": round(len(pcm)/16000*1e6), "seconds": elapsed,
              "options": options, "inputLines": len(lines), "outputSegments": len(data["segments"]),
              "audioAndTextOnly": True, "confirmed": False,
              "mode": "asr-window-refinement" if args.asr_windows else "global-known-text"}
    try:
        candidates = map_aligned_lines(lines, data["segments"], report["durationUs"])
        if args.asr_windows:
            for candidate in candidates:
                candidate["issues"].append("depends-on-asr-window")
        (args.output/"candidates.json").write_text(json.dumps(candidates, ensure_ascii=False, indent=2)+"\n")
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
