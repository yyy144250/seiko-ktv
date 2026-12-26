"""Offline SOFA alignment. Output is a proposal, never a project write."""
import argparse
import json
import os
from pathlib import Path
import sys

from kana_engine.sofa_model import model_path, installed


def curves(line, rows):
    """Per display group, store [onset cs, finish cs, kana width] steps."""
    from kana_engine.layout import groups

    result = [[] for _ in groups(line, "ruby")]
    for row in rows:
        start, end = [(row[k]+5000)//10000 for k in ("safeStartUs", "safeEndUs")]
        count = row["lastGroup"] - row["group"] + 1
        if end - start < count:
            raise ValueError("音拍短于字幕精度")
        for i in range(count):
            result[row["group"]+i].append([
                start+(end-start)*i//count, start+(end-start)*(i+1)//count,
                len(row["kana"]) if count == 1 else 1])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("request", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    root = Path(os.environ.get("KANA_MODEL_DIR", ".local/models"))
    # Sofa verifies the digest immediately before loading.
    if not installed(root, verify=False):
        raise ValueError("请先在模型设置安装 SOFA 日语歌声音拍模型")
    import soundfile as sf
    from fugashi import Tagger
    from kana_engine.sofa import Sofa, compare_crops

    request = json.loads(args.request.read_text(encoding="utf8"))
    model, tagger = Sofa(model_path(root)), Tagger()
    audio, rate = sf.read(request["audio"], dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)
    if rate != model.rate:
        from scipy.signal import resample_poly
        audio = resample_poly(audio, model.rate, rate)
    duration = round(len(audio)*1e6/model.rate)
    result = []
    lines = request["lines"]
    for i, line in enumerate(lines, 1):
        print(json.dumps({"progress": {"message": f"精细音拍对齐 · {i}/{len(lines)}"}}),
              file=sys.stderr, flush=True)
        try:
            if not (0 <= line["startUs"] < line["endUs"] <= duration+50000):
                continue
            rows = compare_crops(model, audio, line, tagger)["moras"]
            stable = sum(r["fallback"] is None for r in rows)
            if stable:
                result.append({"id": line["id"], "stable": stable, "count": len(rows),
                               "curves": curves(line, rows)})
        except (ValueError, AssertionError):
            continue
    with args.output.open("x", encoding="utf8") as f:
        json.dump(result, f, allow_nan=False)


if __name__ == "__main__":
    try:
        main()
    except ValueError as e:
        print(json.dumps({"userError": str(e)}), file=sys.stderr)
        sys.exit(1)
