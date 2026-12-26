"""Monotone lyric-to-ASR matching. Windows are evidence, never playback cues."""
from collections import Counter
from functools import lru_cache

from .lyrics_normalization import line_similarity, normalize_lines

# Initial heuristics for diagnostics, not calibrated probabilities.
MAX_GAP_US, PARAGRAPH_GAP_US = 2_500_000, 500_000
NO_SPEECH, LOG_PROB, COMPRESSION = .6, -1., 2.4
LENGTH_WEIGHT = .1
FULL_CELLS, BAND = 40_000, 24
SKIP_ASR, MISS_LINE = .16, .24
MIN_SINGLE, MIN_GROUP, REVIEW = .5, .75, .78
GROUP_COST, PARAGRAPH_COST, POSITION_COST = .17, .16, .12
SHORT_CAP, WEAK_CAP = .65, .55
STEPS = ((1, 1), (1, 2), (2, 1), (1, 3), (3, 1))
WEAK = {"possible-non-vocal-text", "low-model-logprob", "high-compression-ratio"}


def _valid_segments(candidates, duration_us):
    valid, rejected, previous = [], [], 0
    for segment in candidates:
        start, end = segment.get("startUs"), segment.get("endUs")
        issues = set(segment.get("issues", []))
        if (type(start) is not int or type(end) is not int or not 0 <= start < end <= duration_us
                or "invalid-time-range" in issues):
            rejected.append({"id": segment["id"], "issue": "invalid-time-range"})
            continue
        if start < previous:
            rejected.append({"id": segment["id"], "issue": "overlapping-time-range"})
            continue
        previous = end
        scores = segment.get("scores", {})
        if (scores.get("no_speech_prob") or 0) > NO_SPEECH:
            issues.add("possible-non-vocal-text")
        if (scores.get("avg_logprob") or 0) < LOG_PROB:
            issues.add("low-model-logprob")
        if (scores.get("compression_ratio") or 0) > COMPRESSION:
            issues.add("high-compression-ratio")
        valid.append({**segment, "issues": issues & WEAK})
    return valid, rejected


def _groups(lines, *, timed=False):
    """Index by exclusive end, then count. Never merge across a long silence."""
    groups = [{} for _ in range(len(lines) + 1)]
    for end in range(1, len(groups)):
        text = kana = ""
        for size in range(1, min(end, 3) + 1):
            line = lines[end-size]
            if not line["normalizedText"]:
                break
            if timed and size > 1 and lines[end-size+1]["startUs"] - line["endUs"] > MAX_GAP_US:
                break
            text, kana = line["normalizedText"] + text, line["normalizedKana"] + kana
            groups[end][size] = (text, kana)
    return groups


def _score(left, right):
    # Length ratio is an upper bound on normalized edit similarity.
    ratio = max(min(len(a), len(b)) / max(len(a), len(b), 1) for a, b in zip(left, right))
    if ratio < MIN_SINGLE:
        return 0.
    similarity = line_similarity({"normalizedText": left[0], "normalizedKana": left[1]},
                                 {"normalizedText": right[0], "normalizedKana": right[1]})
    return (1 - LENGTH_WEIGHT) * similarity + LENGTH_WEIGHT * ratio if similarity >= MIN_SINGLE else 0.


def _has_exact_part(groups, end, size, other):
    # A reading can be an exact match even when the printed form differs.
    for k in range(1, size):
        for part in (groups[end][k], groups[end-size+k][k]):
            if part[0] == other[0] or (part[1] and part[1] == other[1]):
                return True
    return False


def _trace(lines, segments, check_cancel):
    """dp[i,j] ends after i lyric occurrences and j ASR segments. Keep four score rows."""
    n, m = len(lines), len(segments)
    cached_score = lru_cache(maxsize=16384)(_score)
    lyrics, heard = _groups(lines), _groups(segments, timed=True)
    band = m if n*m <= FULL_CELLS else BAND + (m+n-1)//n
    history, back = {}, []
    for i in range(n+1):
        if check_cancel:
            check_cancel()
        center = i*m//n if n else 0
        row, pointers = {}, {}
        history[i] = row
        history.pop(i-4, None)
        back.append(pointers)
        for j in range(max(0, center-band), min(m, center+band)+1):
            if i == j == 0:
                row[0] = 0.
                continue
            best, step = float("-inf"), None
            if j-1 in row:
                best, step = row[j-1] - SKIP_ASR, (0, 1, 0.)
            if i and j in history[i-1] and history[i-1][j] - MISS_LINE > best:
                best, step = history[i-1][j] - MISS_LINE, (1, 0, 0.)
            for a, b in STEPS:
                if a not in lyrics[i] or b not in heard[j] or j-b not in history[i-a]:
                    continue
                left, right = lyrics[i][a], heard[j][b]
                score = cached_score(left, right)
                if score < (MIN_GROUP if a+b > 2 else MIN_SINGLE):
                    continue
                # An exact shorter prefix/suffix must not absorb a missing lyric or extra speech.
                if a > 1 and _has_exact_part(lyrics, i, a, right):
                    continue
                if b > 1 and _has_exact_part(heard, j, b, left):
                    continue
                if min(len(left[0]), len(right[0])) == 1:
                    score = min(score, SHORT_CAP)
                if any(segment["issues"] for segment in segments[j-b:j]):
                    score = min(score, WEAK_CAP)
                # Neighbour context comes from the cumulative path. Gap and position
                # only break close ties, allowing arbitrary intros and bridges.
                cost = GROUP_COST * (a+b-2) + POSITION_COST * abs(i/n - j/m)
                if any(line["paragraphBreakBefore"] for line in lines[i-a+1:i]):
                    cost += PARAGRAPH_COST
                if j > b and lines[i-a]["paragraphBreakBefore"]:
                    if segments[j-b]["startUs"] - segments[j-b-1]["endUs"] < PARAGRAPH_GAP_US:
                        cost += PARAGRAPH_COST
                value = history[i-a][j-b] + 2*score - 1 - cost
                if value > best:
                    best, step = value, (a, b, score)
            if step:
                row[j], pointers[j] = best, step
    i, j = n, m
    while i or j:
        a, b, score = back[i][j]
        yield i-a, j-b, a, b, score
        i, j = i-a, j-b


def match_lyrics(lines, candidates, duration_us, *, check_cancel=None):
    """Return one diagnostic per original occurrence. check_cancel raises to stop."""
    if check_cancel:
        check_cancel()
    lyrics = normalize_lines(lines)
    valid, rejected = _valid_segments(candidates, duration_us)
    segments = [{**s, **key} for s, key in zip(valid, normalize_lines(valid), strict=True)]
    counts = Counter(line["normalizedKana"] for line in lyrics)
    occurrences = Counter(s["normalizedKana"] for s in segments)
    results = [dict(line, window=None, score=0., source="unmatched", segmentIds=[],
                    issues=["unmatched-lyric"]) for line in lyrics]
    skipped = []
    for i, j, a, b, score in _trace(lyrics, segments, check_cancel):
        if not a:
            skipped.append(segments[j]["id"])
            continue
        if not b:
            continue
        group = segments[j:j+b]
        window = {"startUs": group[0]["startUs"], "endUs": group[-1]["endUs"]}
        for line in results[i:i+a]:
            issues = set().union(*(s["issues"] for s in group))
            if a > 1:
                issues.add("shared-window")
            if b > 1:
                issues.add("merged-asr")
            key = line["normalizedKana"]
            if max(counts[key], occurrences[key]) > 1 and counts[key] != occurrences[key]:
                issues.add("ambiguous-repeat")
            if score < REVIEW:
                issues.add("low-confidence")
            line.update(window=window.copy(), score=round(score, 6), source=f"asr-{a}:{b}",
                        segmentIds=[s["id"] for s in group], issues=sorted(issues))
    return {"lines": results, "skippedSegmentIds": skipped[::-1], "rejectedSegments": rejected,
            "unmatched": sum(line["window"] is None for line in results)}
