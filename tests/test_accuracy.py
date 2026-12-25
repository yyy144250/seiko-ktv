import pytest

from scripts.evaluate_accuracy import evaluate


def line(text, start, end):
    return {"surface": text, "startUs": start * 1000, "endUs": end * 1000, "confirmed": True}


def test_cer_keeps_repeated_occurrences_and_handles_different_line_breaks():
    refs = [line("試 験", 0, 100), line("試験", 200, 300)]
    assert evaluate({"review": {"lines": refs}}, asr=[{"surface": "試験試"}])["asr"] == {
        "referenceCharacters": 4, "edits": 1, "cer": .25}
    assert evaluate(refs, asr=[])["asr"]["cer"] == 1


def test_bad_ranges_count_against_coverage_but_not_median_and_percentile():
    refs = [line("朝", 0, 1000), line("昼", 2000, 3000), line("夜", 4000, 5000)]
    pred = [line("朝", 50, 1100), line("昼", 1000, 2100), line("夜", 4200, 5600)]
    scores = evaluate(refs, alignment=pred)["alignment"]
    assert scores["coverage"] == 2 / 3 and scores["bothWithin500ms"] == 1 / 3
    assert scores["start"] == {"medianMs": 125, "p95Ms": 200}
    assert scores["end"] == {"medianMs": 350, "p95Ms": 600}
    assert evaluate(refs[:1], alignment=[line("朝", 0, 0)])["alignment"]["start"] is None


def test_never_treat_unconfirmed_or_mismatched_lyrics_as_ground_truth():
    ref = line("空", 0, 10)
    with pytest.raises(ValueError, match="确认"):
        evaluate([{**ref, "confirmed": False}], asr=[])
    with pytest.raises(ValueError, match="相同分行"):
        evaluate([ref], alignment=[line("雨", 0, 10)])
    with pytest.raises(ValueError, match="不匹配"):
        evaluate({"review": {"generationId": "old", "lines": [ref]}, "generation": {"id": "new"}}, asr=[])
