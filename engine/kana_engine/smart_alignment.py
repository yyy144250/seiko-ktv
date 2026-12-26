"""Local stable-ts alignment with bounded retries and an auditable global fallback."""
from collections import Counter
from copy import deepcopy

from .alignment import map_aligned_lines
from .alignment_quality import DRIFT_US, HARD, assess, collapsed_tokens, rank
from .errors import EngineError

RATE = 16_000
PADDING_US = 600_000
# Leave enough audio before a fresh vocal onset to time the first syllable.
RECOVERY_PREROLL_US = 1_000_000
MIN_SCORE = .85
UNSAFE_RECOVERY = HARD | {"outside-coarse-window", "long-token-gap", "short-line-review", "token-out-of-range"}
WINDOW_OPTIONS = dict(regroup=False, suppress_silence=False, vad=False, verbose=False, normalize_text=False)
ALIGN_OPTIONS = dict(original_split=True, regroup=False, remove_instant_words=False, max_word_dur=None,
                     word_dur_factor=None, nonspeech_skip=None, suppress_silence=False, vad=False, verbose=False)


def reliable(row):
    return (row.get("window") is not None and row["source"] == "asr-1:1"
            and row["score"] >= MIN_SCORE and not row["issues"])


def partitions(matches, duration):
    """Split at adjacent unique anchors. Never cut through a shared ASR window."""
    counts = Counter(row["normalizedKana"] for row in matches)
    anchors = [reliable(row) and counts[row["normalizedKana"]] == 1 for row in matches]
    if not any(anchors):
        return []
    cuts = [(0, 0)]
    for i in range(1, len(matches)):
        if not (anchors[i-1] and anchors[i]):
            continue
        left = matches[i-1]["window"]["endUs"]
        right = matches[i]["window"]["startUs"]
        if right >= left and (right-left >= 1_500_000 or matches[i]["paragraphBreakBefore"]
                              or i-cuts[-1][0] >= 6):
            cuts.append((i, (left+right)//2))
    cuts.append((len(matches), duration))
    return [(i, j, start, end) for (i, start), (j, end) in zip(cuts, cuts[1:])]


def align_slice(model, pcm, lines, start_us, end_us, matches=None):
    """Run one crop. Use the actual sample offset for both line and word timestamps."""
    first = start_us * RATE // 1_000_000
    last = min(len(pcm), (end_us * RATE + 999_999) // 1_000_000)
    if first < 0 or first >= last:
        raise ValueError("Empty alignment crop")
    audio = pcm[first:last].copy()
    offset = first/RATE
    if matches is not None:
        windows, previous = [], start_us
        for line, row in zip(lines, matches, strict=True):
            window = row.get("window")
            if (not reliable(row) or row["id"] != line["id"] or row["surface"] != line["surface"]
                    or not previous <= window["startUs"] < window["endUs"] <= end_us):
                raise ValueError("Incomplete or inconsistent ASR windows")
            windows.append(dict(text=line["surface"], start=window["startUs"]/1e6-offset,
                                end=window["endUs"]/1e6-offset))
            previous = window["endUs"]
        result = model.align_words(audio, windows, language="ja", **WINDOW_OPTIONS)
    else:
        result = model.align(audio, "\n".join(line["surface"] for line in lines), language="ja", **ALIGN_OPTIONS)
    if result is None:
        raise EngineError("ALIGNMENT_INCOMPLETE", "Missing alignment result")
    segments = deepcopy(result.to_dict()["segments"])
    local = map_aligned_lines(lines, segments, round(len(audio)/RATE*1e6))
    if any("invalid-time-range" in cue["issues"] for cue in local):
        raise ValueError("Timing outside alignment crop")
    for segment in segments:
        for item in [segment, *segment.get("words", [])]:
            item["start"] += offset
            item["end"] += offset
    return segments


def smart_candidates(lines, segments, duration):
    """Map surviving slices one occurrence at a time. Leave holes for manual timing."""
    cues = []
    for line, segment in zip(lines, segments, strict=True):
        if segment is None:
            cues.append(dict(id=line["id"], surface=line["surface"], startUs=None, endUs=None,
                             source="manual", confirmed=False, issues=["invalid-time-range"]))
        else:
            cues.extend(map_aligned_lines([line], [segment], duration))
    return cues


def recovery_ranges(matches, cues, flags, duration):
    """Retry drifted phrases as units, including every line sharing an ASR window."""
    groups = []
    for i, (match, cue, issues) in enumerate(zip(matches, cues, flags, strict=True)):
        window = match.get("window")
        if not window or match["score"] < MIN_SCORE or HARD.intersection(issues):
            continue
        drifted = "outside-coarse-window" in issues
        stretched = ("long-token-gap" in issues and
                     (cue["startUs"] < window["startUs"]-DRIFT_US or cue["endUs"] > window["endUs"]+DRIFT_US))
        if not (drifted or stretched):
            continue
        lo, hi = i, i+1
        while lo and matches[lo-1]["window"] == window:
            lo -= 1
        while hi < len(matches) and matches[hi]["window"] == window:
            hi += 1
        if (groups and lo <= groups[-1][1] and
                window["startUs"] <= matches[groups[-1][1]-1]["window"]["endUs"]+DRIFT_US):
            groups[-1][1] = hi
        else:
            groups.append([lo, hi])
    for lo, hi in groups:
        start = matches[lo]["window"]["startUs"]-RECOVERY_PREROLL_US
        end = matches[hi-1]["window"]["endUs"]+PADDING_US
        start = max(start, (cues[lo-1]["endUs"] or 0) if lo else 0)
        end = min(end, (cues[hi]["startUs"] or duration) if hi < len(cues) else duration)
        if start < end:
            yield lo, hi, start, end


def smart_align(model, pcm, lines, matches, alternate=None, check_cancel=None, *, initial=None):
    duration = round(len(pcm)/RATE*1e6)
    if len(lines) != len(matches) or any((l["id"], l["surface"]) != (m["id"], m["surface"])
                                        for l, m in zip(lines, matches)):
        raise ValueError("Mismatched lyric occurrences")
    parts = partitions(matches, duration) if initial is None else []
    trace = {"attempts": [], "mode": "segmented" if initial is None else "global-known-text", "partitions": parts}

    def attempt(kind, audio, lo, hi, start, end, target, windows=False):
        if check_cancel:
            check_cancel()
        begin, finish = target
        record = dict(kind=kind, rows=[lo, hi], target=list(target), startUs=start, endUs=end,
                      method="align_words" if windows else "align", alternate=audio is not pcm)
        trace["attempts"].append(record)
        try:
            segments = align_slice(model, audio, lines[lo:hi], start, end,
                                   matches[lo:hi] if windows else None)
            selected = segments[begin-lo:finish-lo]
            cues = map_aligned_lines(lines[begin:finish], selected, duration)
            flags = assess(cues, matches[begin:finish], duration)
            record.update(candidates=cues, issues=flags)
            return selected, record
        except (InterruptedError, MemoryError):
            raise
        except Exception as exc:
            # Native backends raise different errors for empty/silent crops.
            record["error"] = getattr(exc, "code", type(exc).__name__)
            return None, record

    counts = Counter(row["normalizedKana"] for row in matches)
    assembled = [None] * len(lines) if initial is None else list(initial)
    chosen = []
    for index, (i, j, left, right) in enumerate(parts):
        rows = matches[i:j]
        start = max(left, rows[0]["window"]["startUs"]-PADDING_US) if reliable(rows[0]) else left
        end = min(right, rows[-1]["window"]["endUs"]+PADDING_US) if reliable(rows[-1]) else right
        use_windows = all(reliable(row) and counts[row["normalizedKana"]] == 1 for row in rows)
        best, record = attempt("local", pcm, i, j, start, end, (i, j), use_windows)
        for retry in (1, 2):
            if best and rank(record["issues"]) == (0, 0):
                break
            if retry == 1:
                trial, info = attempt("expanded", pcm, i, j, max(0, start-2_000_000),
                                      min(duration, end+2_000_000), (i, j))
            else:
                a, _, lower, _ = parts[max(0, index-1)]
                _, b, _, upper = parts[min(len(parts)-1, index+1)]
                if (a, b) == (i, j) and alternate is None:
                    break
                trial, info = attempt("merged" if (a, b) != (i, j) else "alternate",
                                      alternate if alternate is not None else pcm,
                                      a, b, lower, upper, (i, j))
            if trial and (not best or rank(info["issues"]) < rank(record["issues"])):
                best, record = trial, info
        if best:
            assembled[i:j] = best
            chosen.append(record)

    def quality(segments):
        return assess(smart_candidates(lines, segments, duration), matches, duration)

    flags = quality(assembled)
    if rank(flags)[0]:
        fallback, record = attempt("global", pcm, 0, len(lines), 0, duration, (0, len(lines)))
        if fallback:
            # Prefer filling only failed occurrences. Do not disturb successful crops
            # unless the mixed result would introduce a boundary conflict.
            mixed = [new if HARD.intersection(row) else old
                     for new, old, row in zip(fallback, assembled, flags, strict=True)]
            mixed_flags = quality(mixed)
            if rank(mixed_flags) < rank(flags):
                assembled, flags = mixed, mixed_flags
                chosen.append(record)
                trace["mode"] = "global-fallback"
            if rank(flags)[0] and rank(record["issues"]) < rank(flags):
                assembled, flags, chosen = fallback, record["issues"], [record]
                trace["mode"] = "global-fallback"
    # Global and expanded crops can all put the same chorus in an instrumental
    # break. Narrow the audio search, never use rough ASR times as final cues.
    cues = smart_candidates(lines, assembled, duration)
    for i, j, start, end in recovery_ranges(matches, cues, flags, duration):
        trial, record = attempt("window-recovery", pcm, i, j, start, end, (i, j))
        if not trial:
            continue
        mixed = assembled[:i] + trial + assembled[j:]
        revised = quality(mixed)
        # Reject collapsed crops and conflicts at either boundary.
        if (rank(revised) < rank(flags)
                and not any(UNSAFE_RECOVERY.intersection(row) for row in revised[i:j])
                and (j == len(lines) or "overlapping-time-range" not in revised[j])
                and not any(collapsed_tokens(cue) for cue in record["candidates"])):
            assembled, flags = mixed, revised
            chosen.append(record)
            if initial is not None:
                trace["mode"] = "global-repaired"
    for record in chosen:
        record["selected"] = True
    if rank(flags)[0]:
        trace["mode"] = "manual"
        for i, row in enumerate(flags):
            if HARD.intersection(row):
                assembled[i] = None
    trace["issues"] = flags
    return assembled, trace
