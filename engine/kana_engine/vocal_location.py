"""Locate imported occurrences in blind ASR, then force-align inside trusted windows."""
from collections import Counter
from itertools import groupby

import numpy as np

from .alignment import map_aligned_lines
from .errors import EngineError
from .lyrics_matching import WEAK, match_lyrics
from .lyrics_normalization import normalize_lines, normalize_text, line_similarity
from .smart_alignment import WINDOW_OPTIONS

# The transcription can span a sustained note or include an entire instrumental
# before its first token. A long token alone cannot justify moving a lyric.
MAX_TOKEN_US = 5_000_000
MAX_GAP_US = 2_500_000
MAX_WINDOW_US = 25_000_000
OPTIONS = dict(WINDOW_OPTIONS, suppress_silence=True)


def split_words(rows, words):
    """Split a merged ASR segment only at actual, text-supported word boundaries."""
    if len(rows) == 1:
        return [(words, rows[0]["score"])]
    if not len(rows) <= len(words) <= 100:
        return []
    keys = normalize_lines([{"id": str(i), "surface": w["text"]} for i, w in enumerate(words)])
    # The matcher merges at most three lines. Retain only the best path to each cut.
    paths = {0: (0, [])}
    for index, row in enumerate(rows):
        remaining = len(rows)-index-1
        next_paths = {}
        for start, (total, path) in paths.items():
            text = kana = ""
            for end in range(start+1, len(words)-remaining+1):
                text += keys[end-1]["normalizedText"]
                kana += keys[end-1]["normalizedKana"]
                if remaining == 0 and end != len(words):
                    continue
                score = line_similarity(row, {"normalizedText": text, "normalizedKana": kana})
                if .45 <= score < .60:
                    # Splitting a compound into ASR tokens can change its dictionary reading.
                    joined = "".join(w["text"] for w in words[start:end])
                    score = max(score, line_similarity(row, normalize_lines([{"id":"part", "surface":joined}])[0]))
                if score < .60 or total+score <= next_paths.get(end, (-1,))[0]:
                    continue
                next_paths[end] = total+score, path+[(words[start:end], score)]
        paths = next_paths
    result = paths.get(len(words), (0, []))[1]
    # A segment sometimes absorbs a pickup from the next lyric. Only discard
    # a suffix separated by a pause when the entire last lyric matches exactly.
    if result and result[-1][1] < .9 and len(rows[-1]["normalizedKana"]) >= 4:
        tail = result[-1][0]
        for cut in range(1, min(4, len(tail))):
            if tail[-cut]["startUs"]-tail[-cut-1]["endUs"] < 400_000:
                continue
            prefix = normalize_lines([{"id": "tail", "surface": "".join(w["text"] for w in tail[:-cut])}])[0]
            if line_similarity(rows[-1], prefix) == 1:
                result[-1] = tail[:-cut], 1.
                break
    return result


def _tokens(segments):
    result = []
    for segment in segments:
        words = segment.get("words") or []
        if not words or normalize_text("".join(w["text"] for w in words)) != normalize_text(segment["surface"]):
            return []
        for w in words:
            a, b = w.get("startUs"), w.get("endUs")
            if type(a) is not int or type(b) is not int or not segment["startUs"] <= a <= b <= segment["endUs"]:
                return []
            if result and a < result[-1]["endUs"]:
                return []
            if a == b and not normalize_text(w["text"]):
                continue
            result.append(w)
    return result


def plan_locations(lines, segments, duration):
    report = match_lyrics(lines, segments, duration)
    matches = report["lines"]
    occurrences = Counter(m["normalizedKana"] for m in matches)
    by_id = {s["id"]: s for s in segments}
    for ids, group in groupby(matches, key=lambda row: row["segmentIds"]):
        rows = list(group)
        if not ids or rows[0]["score"] < .72:
            continue
        if any((WEAK | {"ambiguous-repeat"}).intersection(row["issues"]) for row in rows):
            continue
        words = _tokens([by_id[key] for key in ids])
        if not words:
            continue
        cuts = split_words(rows, words)
        if len(cuts) != len(rows):
            continue
        for row, (part, score) in zip(rows, cuts):
            i = row["originalIndex"]
            original = lines[i]
            if original.get("words") or len(row["normalizedKana"]) < 2:
                continue
            start, end = part[0]["startUs"], part[-1]["endUs"]
            if not 150_000 <= end-start <= MAX_WINDOW_US:
                continue
            if any(w["endUs"]-w["startUs"] > MAX_TOKEN_US for w in part) or any(
                    b["startUs"]-a["endUs"] > MAX_GAP_US for a, b in zip(part, part[1:])):
                continue
            # A repeat or a short response must never jump to another chorus.
            distance = abs(start-original["startUs"])
            if distance > 2_000_000 and (occurrences[row["normalizedKana"]] != 1 or
                    len(row["normalizedKana"]) < 4 or row["score"] < .8 or score < .72):
                continue
            if distance > 5_000_000 and row["score"] < .90 and len(rows) == 1:
                continue
            # Empty LRC timestamps are explicit section boundaries.
            if original.get("endMarker") and end > original["endUs"]:
                end = original["endUs"]
            if original.get("paragraphBreakBefore") and i and lines[i-1].get("endMarker"):
                start = max(start, lines[i-1]["endUs"])
            if end-start >= 150_000:
                row["search"] = {"startUs": start, "endUs": end}
                row["partScore"] = round(score, 5)
    return report


def audible(pcm, start, end):
    """Reject silence and long holes in a proposed line. Energy alone never places a line."""
    clip = pcm[start*16//1000:end*16//1000]
    frames = clip[:len(clip)//800*800].reshape(-1, 800)
    if not len(frames):
        return False
    rms = np.sqrt(np.mean(frames**2, axis=1))
    active = np.flatnonzero(rms > max(.0015, float(np.percentile(rms, 90))*.06))
    return (len(active) >= len(frames)*.2 and active[0] < 25 and len(frames)-1-active[-1] < 25
            and (len(active) == 1 or max(np.diff(active)) < 50))


FRAME_US = 50_000


def voice_frames(pcm):
    """Relative energy of the analysis track, in 50 ms frames."""
    frames = pcm[:len(pcm)//800*800].reshape(-1, 800)
    if not len(frames):
        return np.zeros(0, dtype=bool)
    rms = np.sqrt(np.einsum("ij,ij->i", frames, frames)/800)
    return rms > max(.004, float(np.percentile(rms, 95))*.089)


def clips_voice(active, original, cue):
    """A local match can lose the sustain after the last recognised token."""
    a, b = original["startUs"], original["endUs"]
    x, y = cue["startUs"], cue["endUs"]
    if x >= b or y <= a:
        return False
    if y-x < 500_000 <= b-a:
        return True
    def voiced(start, end):
        return np.count_nonzero(active[start//FRAME_US:end//FRAME_US])
    return voiced(a, b)-voiced(x, y) >= 14


def preserve_pauses(active, cue):
    """Snap a nearby word boundary to the two sides of a long quiet dip.

    Alignment may stretch one syllable across a breath. Keep each word on
    its original side of the nearest boundary, without inventing more words.
    """
    words = cue.get("words") or []
    if len(words) < 2:
        return
    offset = (cue["startUs"]+FRAME_US-1)//FRAME_US
    frames = active[offset:cue["endUs"]//FRAME_US]
    edges = np.flatnonzero(np.diff(np.r_[False, ~frames, False]))
    for a, b in edges.reshape(-1, 2):
        if b-a < 18 or a == 0 or b == len(frames):
            continue
        start, end = (offset+int(a))*FRAME_US, (offset+int(b))*FRAME_US
        best = None
        for left, right in zip(words, words[1:]):
            if left["startUs"]+80_000 > start or right["endUs"]-80_000 < end:
                continue
            # Never fill an existing gap. Move a touching boundary only
            # when it is inside the dip or within half a second of it.
            x, y = left["endUs"], right["startUs"]
            if x <= start and y >= end:
                best = None
                break
            distance = max(0, start-x, y-end)
            if distance <= 500_000 and (best is None or distance < best[0]):
                best = distance, left, right
        if best:
            _, left, right = best
            if left["endUs"] == right["startUs"]:
                left["endUs"], right["startUs"] = start, end
            else:
                left["endUs"] = min(left["endUs"], start)
                right["startUs"] = max(right["startUs"], end)


def align_located(model, pcm, lines, report):
    """Run local timing once for all plausible occurrences. Keep failures addressable by ID."""
    duration = len(pcm)*1_000_000//16000
    rows = [row for row in report["lines"] if row.get("search")]
    windows = [{"text": r["surface"], "start": r["search"]["startUs"]/1e6,
                "end": r["search"]["endUs"]/1e6} for r in rows]
    raw = model.align_words(pcm, windows, language="ja", **OPTIONS).to_dict() if rows else {"segments": []}
    if len(raw["segments"]) != len(rows):
        raise ValueError("Vocal location did not preserve occurrence count")
    output = [{"id": l["id"], "surface": l["surface"], "issues": ["vocal-location-uncertain"]} for l in lines]
    active = voice_frames(pcm)
    for row, segment in zip(rows, raw["segments"], strict=True):
        i = row["originalIndex"]
        if not segment:
            continue
        try:
            cue, = map_aligned_lines([lines[i]], [segment], duration)
        except (EngineError, ValueError, TypeError, KeyError):
            continue
        if "invalid-time-range" in cue["issues"] or not audible(pcm, cue["startUs"], cue["endUs"]):
            continue
        if clips_voice(active, lines[i], cue):
            continue
        preserve_pauses(active, cue)
        output[i] = dict(cue, search=row["search"], score=row["score"])
    return raw, output


def _phrase_score(text, heard):
    a, b = normalize_lines([{"id": "reference", "surface": text}, {"id": "asr", "surface": heard}])
    return line_similarity(a, b)


def _onset(rms, threshold, left, right, near):
    """Choose the nearest upward transition into a sustained sound."""
    edges = [i for i in range(max(1, left), min(len(rms)-3, right))
             if rms[i-1] < threshold <= rms[i] and (rms[i:i+4] >= threshold).sum() >= 3]
    return min(edges, key=lambda i: abs(i-near)) if edges else None


def _recover_pickup(line, words, rms, threshold, lower, previous=None):
    """Recover a separated pickup / held vowel / lyric using local ASR on both sides.

    A global match can discard the pickup as part of the previous segment,
    especially on a repeat. Never jump beyond the preceding imported line.
    """
    import re
    match = re.fullmatch(r"(.{2,20}?)([\s…、,]+[あぁいぃうぅえぇおぉアァイィウゥエェオォー]+[\s…、,]+)(.+)", line["surface"])
    if not match:
        return
    head, vowel, tail = match.groups()
    start, stop = line["startUs"], line["endUs"]
    if len(normalize_text(tail)) < 5 or not 1_000_000 <= stop-start <= 12_000_000:
        return
    # Stay within this occurrence. A split first word may include the preceding breath.
    before = [w for w in words if max(lower+150_000, start-12_000_000) < w["endUs"] < start-2_000_000]
    after = [w for w in words if start-400_000 < w["endUs"] <= stop+300_000 and w["startUs"] < stop]
    # The previous line can trail its nominal end by one ASR token.
    while before and before[0]["startUs"] < lower and before[0]["endUs"] <= lower+900_000:
        before.pop(0)
    while before and re.fullmatch("[あぁいぃうぅえぇおぉー]+", normalize_text(before[-1]["text"])):
        before.pop()
    if not before or not after or len(before)>32 or len(after)>64:
        return
    if any(w["endUs"]-w["startUs"] > MAX_TOKEN_US for w in before+after):
        return
    head_score = _phrase_score(head, "".join(w["text"] for w in before))
    tail_score = _phrase_score(tail, "".join(w["text"] for w in after))
    score = (head_score+tail_score)/2
    if (min(head_score, tail_score) < .5 or (score < .72 and not previous)
            or abs(after[0]["startUs"]-start) > 2_000_000):
        return
    first = before[0]["endUs"]//FRAME_US
    a = _onset(rms, threshold, max(lower//FRAME_US, first-24), first+2, first-8)
    b = _onset(rms, threshold, start//FRAME_US-26, start//FRAME_US+31, start//FRAME_US)
    if a is None or b is None or not 70 <= b-a <= 240 or b*FRAME_US >= stop:
        return
    if a*FRAME_US < lower or stop-a*FRAME_US > MAX_WINDOW_US:
        return
    # A real breath between the pickup and sustained response; never
    # distribute a known vowel evenly across a silent instrumental.
    valley = rms[a:b]
    if (valley >= threshold).mean() < .70:
        return
    gaps = np.flatnonzero(np.diff(np.r_[False, valley < threshold, False])).reshape(-1, 2)
    if not len(gaps) or max(j-i for i, j in gaps) > 30:
        return
    breaks = [(a+int(i), a+int(j)) for i,j in gaps if j-i>=2]
    pause = [(i,j) for i,j in breaks if i-a>=20 and b-j>=20 and i*FRAME_US>=before[-1]["endUs"]-250_000]
    if len(pause)!=1:
        return
    left, right = pause[0]
    finish = next((i for i,j in breaks if j>=b-2), b)
    if finish-right<10 or max(left-a,finish-right)>100:
        return
    parts = [(head, a, left), (vowel, right, finish)]
    # A sustained final kana often outlasts the other words in the pickup.
    last = before[-1]
    edge = last["startUs"]//FRAME_US
    if (len(before)>1 and head.endswith(last["text"].strip()) and len(last["text"].strip())==1
            and a+3 <= edge <= left-5 and not any(r["end"]==len(head) for r in line.get("readings", []))):
        parts[:1] = [(head[:-1], a, edge), (head[-1], edge, left)]
    timed = [dict(text=text, startUs=x*FRAME_US, endUs=y*FRAME_US) for text,x,y in parts]
    timed.append(dict(text=tail, startUs=b*FRAME_US, endUs=stop))
    if score < .72:
        # Weak text must also match a previously recovered identical lyric
        # at both local breath boundaries and the end. Never copy its times.
        old = previous["words"]
        if tail_score < .60 or any(abs((x-previous["startUs"])-(y-a*FRAME_US)) > 450_000 for x, y in (
                (old[-2]["startUs"], timed[-2]["startUs"]), (old[-1]["startUs"], timed[-1]["startUs"]),
                (previous["endUs"], stop))):
            return
        score = min(previous["score"], (head_score+tail_score+2)/4)
    return dict(id=line["id"], surface=line["surface"], startUs=a*FRAME_US, endUs=stop, words=timed,
                search=dict(startUs=a*FRAME_US, endUs=stop), score=round(score, 5),
                pickup=True, issues=["alignment-needs-review"])


def check_vocal_gaps(pcm, lines, segments, candidates):
    """Only for separated vocals. Uncovered energy by itself is a review hint."""
    from .lyrics_matching import _valid_segments

    frames = pcm[:len(pcm)//800*800].reshape(-1, 800)
    if not len(frames):
        return
    rms = np.sqrt(np.einsum("ij,ij->i", frames, frames)/800)
    peak = float(np.percentile(rms, 95))
    active = rms > max(.004, peak*.089)
    valid, _ = _valid_segments(segments, len(pcm)*1_000_000//16000)
    words = []
    for seg in valid:
        if seg["issues"]:
            continue
        # Some decoders end the ASR segment before the last word ends.
        # Only use fully contained words from a segment with matching text.
        raw = seg.get("words") or []
        if normalize_text("".join(w["text"] for w in raw)) != normalize_text(seg["surface"]):
            continue
        words.extend(w for w in raw if normalize_text(w["text"]) and
                     type(w.get("startUs")) is int and type(w.get("endUs")) is int and
                     seg["startUs"] <= w["startUs"] < w["endUs"] <= seg["endUs"])
    recovered = {}
    for i, (line, candidate) in enumerate(zip(lines, candidates, strict=True)):
        if not i or lines[i-1].get("endMarker") or line.get("words"):
            continue
        # The previous subtitle itself can be several seconds late. Use its
        # newly aligned end. The client rejects both rows on overlap.
        lower = candidates[i-1].get("endUs", lines[i-1]["endUs"])
        start = line["startUs"]
        if start-lower < 3_700_000:
            continue
        gap = active[max(lower//FRAME_US+8, start//FRAME_US-240):start//FRAME_US-6]
        if gap.sum()<60 or gap.mean()<.5:
            continue
        if candidate.get("startUs", start) < start-2_000_000:
            continue
        key = normalize_text(line["surface"])
        pickup = _recover_pickup(line, words, rms, max(.008, peak*.20), lower, recovered.get(key))
        candidate["gapUs"] = int(gap.sum())*FRAME_US
        if pickup and audible(pcm, pickup["startUs"], pickup["endUs"]):
            pickup["gapUs"] = candidate["gapUs"]
            candidates[i] = pickup
            recovered.setdefault(key, pickup)
