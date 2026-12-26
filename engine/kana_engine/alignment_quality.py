"""Deterministic review flags. Penalties compare attempts on the same lyric rows only."""

SHORT_US, LONG_US, DRIFT_US = 180_000, 20_000_000, 2_000_000
HARD = {"missing-time", "invalid-time-range", "overlapping-time-range"}
RETRY = HARD | {"zero-duration-token", "short-line-review", "long-line-review", "long-token-gap",
                "outside-coarse-window", "token-out-of-range", "low-confidence",
                "possible-non-vocal-text", "low-model-logprob", "ambiguous-repeat",
                "unmatched-lyric", "possible-version-mismatch"}


def long_token_gap(cue):
    words = cue.get("words", [])
    return any(b["startUs"] - a["endUs"] > 4_000_000 for a, b in zip(words, words[1:]))


def collapsed_tokens(cue):
    words = cue.get("words", [])
    return bool(words) and sum(w["endUs"] <= w["startUs"] for w in words)*2 >= len(words)


def needs_local_check(cues):
    """Gate extra transcription in the normal whole-track workflow."""
    return any(long_token_gap(cue) or (len(cue.get("words", [])) >= 4 and collapsed_tokens(cue))
               for cue in cues)


def assess(cues, matches, duration_us, previous_end=0):
    """One issue list per expected occurrence. Never repair, drop or confirm cues."""
    issues = []
    mismatch = len(matches) >= 3 and sum(not m.get("window") for m in matches) * 2 >= len(matches)
    for index, match in enumerate(matches):
        cue = cues[index] if index < len(cues) else {}
        flags = set(match.get("issues", [])) | set(cue.get("issues", []))
        if mismatch:
            flags.add("possible-version-mismatch")
        window = match.get("window")
        if not window:
            flags.add("unmatched-lyric")
        elif match.get("score", 1) < .78:
            flags.add("low-confidence")
        start, end = cue.get("startUs"), cue.get("endUs")
        if type(start) is not int or type(end) is not int:
            flags.add("missing-time")
        elif not 0 <= start < end <= duration_us:
            flags.add("invalid-time-range")
        else:
            if start < previous_end:
                flags.add("overlapping-time-range")
            previous_end = max(previous_end, end)
            if end-start < SHORT_US:
                flags.add("short-line-review")
            if end-start > LONG_US:
                flags.add("long-line-review")
            if long_token_gap(cue):
                flags.add("long-token-gap")
            if window and (start > window["endUs"] + DRIFT_US or end < window["startUs"] - DRIFT_US):
                flags.add("outside-coarse-window")
            for word in cue.get("words", []):
                if word["endUs"] <= word["startUs"]:
                    flags.add("zero-duration-token")
                if word["startUs"] < start or word["endUs"] > end:
                    flags.add("token-out-of-range")
        issues.append(sorted(flags))
    return issues


def rank(issues):
    """Lexicographic: invalid rows first, then timing defects. Ties keep the original."""
    return (sum(bool(HARD.intersection(row)) for row in issues),
            sum(len(RETRY.intersection(row)) for row in issues))
