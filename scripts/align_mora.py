"""Offline SOFA alignment. Output is a proposal, never a project write."""
import argparse
import json
import os
from pathlib import Path
import sys

from kana_engine.sofa_model import model_path, installed


def curves(line, rows, fields=("safeStartUs", "safeEndUs"), *, round_short=False):
    """Per display group, store [onset cs, finish cs, kana width] steps."""
    from kana_engine.layout import groups

    result = [[] for _ in groups(line, "ruby")]
    first, limit = [(line[k]+5000)//10000 for k in ("startUs", "endUs")]
    previous = first
    for index, row in enumerate(rows):
        start, end = [(row[k]+5000)//10000 for k in fields]
        start, end = max(first, start), min(limit, end)
        count = row["lastGroup"] - row["group"] + 1
        # An isolated sub-centisecond mora can round to a single point.
        # Use one free ASS tick intersecting the measured sound. Never
        # move its neighbours, bridge silence or revive a clipped phone.
        if (round_short and count == 1 and start == end and first <= start <= limit
                and line["startUs"] <= row[fields[0]] < row[fields[1]] <= line["endUs"]):
            a, b = (row[k] for k in fields)
            following = min(limit, (rows[index+1][fields[0]]+5000)//10000) if index+1 < len(rows) else limit
            if a < b and b > start*10000 and start < following:
                end += 1
            elif a < start*10000 and start > previous:
                start -= 1
        if start < previous:
            raise ValueError("音拍重叠")
        previous = end
        if end - start < count:
            raise ValueError("音拍短于字幕精度")
        for i in range(count):
            result[row["group"]+i].append([
                start+(end-start)*i//count, start+(end-start)*(i+1)//count,
                len(row["kana"]) if count == 1 else 1])
    return result


def timing_proposal(line, rows, *, allow_unstable=False):
    """Store the guarded and original SOFA timings independently for A/B playback."""
    stable = sum(r["fallback"] is None for r in rows)
    result = {"id": line["id"], "stable": stable, "count": len(rows)}
    if stable or allow_unstable:
        try:
            result["curves"] = curves(line, rows)
        except ValueError:
            pass
    # Select one complete inference, never splice timings across crops. The
    # tight crop excludes neighbouring lyrics. Padded crops may rescue short phones.
    for round_short in (False, True):
        for fields in (("tightStartUs", "tightEndUs"), ("startUs", "endUs"),
                       ("repeatStartUs", "repeatEndUs")):
            try:
                result["directCurves"] = curves(line, rows, fields, round_short=round_short)
                return result
            except ValueError:
                continue
    return result


def split_phrases(line):
    """Only cut at matching word and display boundaries across a real pause."""
    from kana_engine.layout import groups

    words = line.get("words") or []
    if len(words) < 2 or "".join(w["text"] for w in words) != line["surface"]:
        return [line]
    boundaries, pos = set(), 0
    for text, _ in groups(line, "ruby"):
        pos += len(text)
        boundaries.add(pos)
    parts = []
    start = first = pos = 0
    previous = line["startUs"]
    for i, word in enumerate(words):
        if not previous <= word["startUs"] < word["endUs"] <= line["endUs"]:
            return [line]
        previous = word["endUs"]
        pos += len(word["text"])
        if i+1 < len(words) and (words[i+1]["startUs"] - previous < 550_000
                or pos not in boundaries or line["surface"][pos:pos+1] in "ゃゅょャュョー"):
            continue
        if previous-words[first]["startUs"] < 250_000:
            return [line]
        readings = [dict(r, start=r["start"]-start, end=r["end"]-start)
                    for r in line["readings"] if start <= r["start"] < pos]
        parts.append(dict(line, surface=line["surface"][start:pos], readings=readings,
                          startUs=words[first]["startUs"], endUs=previous, words=words[first:i+1]))
        start, first = pos, i+1
    return parts if len(parts) > 1 else [line]


def align_phrases(model, audio, line, tagger):
    from kana_engine.sofa import compare_crops

    # Infer each uninterrupted phrase separately. Keep both edges of
    # the breath even if a padded crop extends into the next phrase.
    parts = split_phrases(line)
    proposals = [timing_proposal(part, compare_crops(model, audio, part, tagger)["moras"],
                                 allow_unstable=len(parts) > 1) for part in parts]
    if len(proposals) == 1:
        return proposals[0]
    result = {"id": line["id"], "count": sum(p["count"] for p in proposals),
              "stable": sum(p["stable"] for p in proposals)}
    for field in ("curves", "directCurves"):
        if (field == "directCurves" or result["stable"]) and all(field in p for p in proposals):
            result[field] = [curve for p in proposals for curve in p[field]]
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
    from kana_engine.sofa import Sofa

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
            proposal = align_phrases(model, audio, line, tagger)
            if "curves" in proposal or "directCurves" in proposal:
                result.append(proposal)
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
