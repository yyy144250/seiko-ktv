from kana_engine.alignment_quality import assess, rank


def test_flags_cover_missing_out_of_bounds_overlap_and_suspicious_tokens():
    matches = [{"window": None, "issues": ["possible-non-vocal-text", "ambiguous-repeat"]},
               {"window": {"startUs": 9_000_000, "endUs": 10_000_000}, "score": .4}, {}, {}, {}]
    cues = [{"startUs": 1, "endUs": 500_000},
            {"startUs": 200_000, "endUs": 201_000, "words": [{"startUs": 0, "endUs": 0}]},
            {"startUs": 600_000, "endUs": 25_000_000}, {"startUs": -1, "endUs": 2}]
    flags = assess(cues, matches, 30_000_000)
    assert {"possible-version-mismatch", "possible-non-vocal-text", "ambiguous-repeat"} <= set(flags[0])
    assert {"low-confidence", "overlapping-time-range", "short-line-review", "zero-duration-token",
            "outside-coarse-window", "token-out-of-range"} <= set(flags[1])
    assert "long-line-review" in flags[2]
    assert "invalid-time-range" in flags[3]
    assert "missing-time" in flags[4]
    assert rank(flags)[0] == 3
    assert rank([["invalid-time-range"]]) > rank([["short-line-review", "low-confidence"]])
