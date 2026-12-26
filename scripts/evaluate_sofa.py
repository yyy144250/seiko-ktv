"""Read-only SOFA v1.0.3 experiment. Run with trusted SOFA checkout on PYTHONPATH."""
import argparse
import json
from pathlib import Path
import time

import numpy as np

from kana_engine.mora import absolute_intervals, baseline, guarded_timing, mora_sequence, particle_readings
from kana_engine.project import digest


CHECKPOINT = "f5276224ca689a0d63248794353f0c4626442c662e3897d31212d84104bd2d8b"


class Sofa:
    def __init__(self, checkpoint):
        if digest(checkpoint) != CHECKPOINT:
            raise ValueError("请使用实验记录指定的 akm_ja_v001 模型")
        import torch
        from modules.task.forced_alignment import LitForcedAlignmentTask

        data = torch.load(checkpoint, map_location="cpu", weights_only=True)
        self.model = LitForcedAlignmentTask(**data["hyper_parameters"])
        self.model.load_state_dict(data["state_dict"], strict=True)
        self.model.eval()
        self.model.set_inference_mode("force")
        self.model.on_predict_start()
        self.rate = self.model.melspec_config["sample_rate"]

    def align(self, audio, line, seq, padding):
        import torch

        start = max(0, round((line["startUs"] - padding) * self.rate / 1e6))
        stop = min(len(audio), round((line["endUs"] + padding) * self.rate / 1e6))
        waveform = torch.from_numpy(audio[start:stop])
        phones = ["SP"]
        for m in seq:
            phones.extend(m.phones)
            phones.append("SP")
        if set(phones) - self.model.vocab.keys():
            raise ValueError("模型不支持当前音素")
        if len(waveform) < self.rate // 4 or len(waveform) > self.rate * 30:
            raise ValueError("实验只处理 0.25–30 秒的窗口")
        with torch.inference_mode():
            mel = self.model.get_melspec(waveform).unsqueeze(0)
            if not torch.isfinite(mel).all() or mel.std() < 1e-5:
                raise ValueError("无有效人声特征")
            mel = ((mel - mel.mean()) / mel.std()).repeat_interleave(
                self.model.melspec_config["scale_factor"], dim=-1)
            labels, intervals, _, _, score, _, _ = self.model._infer_once(
                mel, len(waveform) / self.rate, phones)
        if not np.isfinite(score):
            raise ValueError("无有效评分")
        return absolute_intervals(seq, labels, intervals, start, self.rate, len(waveform)), float(score)


def run_line(sofa, audio, line, tagger):
    from kana_engine.sofa import compare_crops
    return compare_crops(sofa, audio, line, tagger, pilot=True)


def compare_repeats(rows, audio, rate):
    """A consistency proxy only. Warp repeated vocal excerpts independently of lyric timing."""
    import librosa

    hop = round(rate / 100)

    def features(line):
        a = max(0, round((line["startUs"] - 500000) * rate / 1e6))
        b = round((line["endUs"] + 500000) * rate / 1e6)
        mel = librosa.feature.melspectrogram(y=audio[a:b], sr=rate, n_fft=2048,
                                            hop_length=hop, n_mels=64, fmax=10000)
        return librosa.power_to_db(mel, ref=np.max, top_db=70), a * 1e6 / rate

    first, pairs = {}, []
    for row in rows:
        key = tuple(x["kana"] for x in row["moras"])
        if len(key) < 4:
            continue
        other = first.setdefault(key, row)
        if other is row:
            continue
        x, ax = features(other)
        y, by = features(row)
        _, path = librosa.sequence.dtw(X=x, Y=y, metric="euclidean", global_constraints=True, band_rad=.15)
        errors = {field: [] for field in ("oldStartUs", "startUs", "safeStartUs")}
        for m, n in zip(other["moras"][1:], row["moras"][1:], strict=True):
            for field, samples in errors.items():
                frame = round((m[field] - ax) * rate / (hop * 1e6))
                target = path[path[:, 0] == frame, 1]
                if not len(target):
                    raise ValueError("对照时间超出人声范围")
                expected = by + float(np.median(target)) * hop * 1e6 / rate
                samples.append(round(abs(expected - n[field]) / 1000, 3))
        pairs.append({"lines": [other["line"], row["line"]], "differenceMs": errors})
    return pairs


def write_preview(output, report, vocals):
    import os
    from urllib.parse import quote

    page = Path(__file__).with_name("sofa_preview.html").read_text(encoding="utf8")
    relative = os.path.relpath(vocals.resolve(), output.resolve().parent)
    data = json.dumps({"audio": quote(Path(relative).as_posix()), **report}, ensure_ascii=False,
                      allow_nan=False).replace("<", r"\u003c")
    with output.open("x", encoding="utf8") as f:
        f.write(page.replace("/*REPORT*/null", data))


def main():
    import soundfile as sf
    from fugashi import Tagger

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.suffix != '.json' or args.output.exists() or args.output.with_suffix('.html').exists():
        parser.error("请指定新的报告路径")
    project = json.loads(args.project.read_text(encoding="utf8"))
    review = project["review"]
    generation = review["generationId"]
    if generation != project["generation"]["id"] or Path(generation).name != generation or generation in ("", ".", ".."):
        raise ValueError("无匹配的生成版本")
    stems = args.project.parent / "generations" / generation / "stems"
    info = json.loads((stems / "report.json").read_text(encoding="utf8"))
    sha = digest(stems / "vocals.wav")
    if not any(x["file"] == "vocals.wav" and x["sha256"] == sha for x in info["artifacts"]):
        raise ValueError("人声校验失败")
    sofa, tagger = Sofa(args.checkpoint), Tagger()
    audio, rate = sf.read(stems / "vocals.wav", dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)
    if rate != sofa.rate:
        from scipy.signal import resample_poly
        audio = resample_poly(audio, sofa.rate, rate)
    result = {"modelSha256": CHECKPOINT, "vocalsSha256": sha, "generationId": generation,
              "revision": review["revision"], "lines": []}
    started = time.perf_counter()
    for i, line in enumerate(review["lines"], 1):
        row = {k: line[k] for k in ("id", "startUs", "endUs")}
        row["line"] = i
        try:
            if not all(type(row[k]) is int for k in ("startUs", "endUs")) or not (
                    0 <= row["startUs"] < row["endUs"] <= round(len(audio) * 1e6 / sofa.rate)):
                raise ValueError("句子时间无效")
            row.update(run_line(sofa, audio, line, tagger))
        except (ValueError, AssertionError) as e:
            row.update(error=str(e) or "模型无法匹配", moras=[])
        result["lines"].append(row)
        print(i, len(row["moras"]), row.get("error", row.get("warnings")), flush=True)
    result["alignmentSeconds"] = round(time.perf_counter() - started, 2)
    result["repeats"] = compare_repeats(result["lines"], audio, sofa.rate)
    args.output.parent.mkdir(exist_ok=True, parents=True)
    with args.output.open("x", encoding="utf8") as f:
        json.dump(result, f, ensure_ascii=False, allow_nan=False, indent=2)
    write_preview(args.output.with_suffix(".html"), result, stems / "vocals.wav")


if __name__ == "__main__":
    main()
