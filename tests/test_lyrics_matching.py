from copy import deepcopy

import pytest

from kana_engine.lyrics_matching import match_lyrics


def lyrics(*texts):
    return [dict(id=f"L{i}", surface=text) for i, text in enumerate(texts)]


def heard(*texts):
    return [dict(id=f"S{i}", surface=text, startUs=i*2_000_000, endUs=i*2_000_000+1_000_000)
            for i, text in enumerate(texts)]


def test_three_repeats_intro_bridge_and_extra_speech():
    lines = lyrics("朝日", "青い空", "休憩", "青い空", "夜中", "青い空")
    lines[3]["paragraphBreakBefore"] = True
    candidates = heard("案内", "朝日", "あおいそら", "休憩", "青い空", "夜中", "青い空", "完了")
    for i, cue in enumerate(candidates):
        gap = 60_000_000 if i < 4 else 160_000_000
        cue["startUs"] += gap
        cue["endUs"] += gap
    before = deepcopy(lines)
    report = match_lyrics(lines, candidates, 200_000_000)
    assert lines == before
    assert report["skippedSegmentIds"] == ["S0", "S7"]
    assert [row["segmentIds"] for row in report["lines"]] == [[f"S{i}"] for i in range(1, 7)]
    assert [row["window"]["startUs"] for row in report["lines"]] == [
        cue["startUs"] for cue in candidates[1:-1]]
    assert report["lines"][3]["paragraphBreakBefore"]


@pytest.mark.parametrize("n", [2, 3])
def test_split_and_shared_windows(n):
    parts = ["あか", "あお", "みどり"][:n]
    joined = "".join(parts)
    report = match_lyrics(lyrics(joined), heard(*parts), 10_000_000)
    row, = report["lines"]
    assert row["source"] == f"asr-1:{n}" and "merged-asr" in row["issues"]
    assert row["window"] == {"startUs": 0, "endUs": (2*n-1)*1_000_000}
    shared = match_lyrics(lyrics(*parts), heard(joined), 10_000_000)["lines"]
    assert len(shared) == n
    for row in shared:
        assert row["source"] == f"asr-{n}:1" and "shared-window" in row["issues"]
        assert row["window"] == {"startUs": 0, "endUs": 1_000_000}
        assert "startUs" not in row and "endUs" not in row


def test_missing_repeat_no_reuse_and_no_short_suffix_absorption():
    lines = lyrics("おはよう", "ね", "またあした", "おはよう")
    report = match_lyrics(lines, heard("おはよう", "またあした"), 5_000_000)
    first, short, _, last = report["lines"]
    assert first["segmentIds"] == ["S0"] and "ambiguous-repeat" in first["issues"]
    assert short["window"] is last["window"] is None
    assert report["unmatched"] == 2


def test_bad_windows_unmatched_and_weak_evidence():
    texts = ["abc", "xyz", "!", "a", "hello", "broken"]
    cues = heard(*texts)
    cues[1]["startUs"] = 50
    cues[4]["scores"] = dict(no_speech_prob=.9, avg_logprob=-2, compression_ratio=3)
    cues[5].pop("startUs")
    report = match_lyrics(lyrics(*texts), cues, 15_000_000)
    assert [r["id"] for r in report["rejectedSegments"]] == ["S1", "S5"]
    rows = report["lines"]
    assert [row["id"] for row in rows if not row["window"]] == ["L1", "L2", "L5"]
    assert rows[3]["score"] < .7 and "low-confidence" in rows[3]["issues"]
    assert rows[4]["score"] < .6
    assert set(rows[4]["issues"]) == {"possible-non-vocal-text", "low-model-logprob",
                                      "high-compression-ratio", "low-confidence"}


def test_empty_inputs_and_long_gap_not_merged():
    assert match_lyrics([], heard("abc"), 1_000_000)["skippedSegmentIds"] == ["S0"]
    assert match_lyrics(lyrics("abc"), [], 1_000_000)["unmatched"] == 1
    cues = heard("abc", "def")
    cues[1].update(startUs=50_000_000, endUs=51_000_000)
    result = match_lyrics(lyrics("abcdef"), cues, 60_000_000)
    assert len(result["lines"][0]["segmentIds"]) < 2


def test_banded_search_deterministic_and_cancellable():
    texts = [f"line{i}" for i in range(300)]
    args = (lyrics(*texts), heard(*texts), 600_000_000)
    first = match_lyrics(*args)
    assert first == match_lyrics(*args)
    assert [line["segmentIds"] for line in first["lines"]] == [[f"S{i}"] for i in range(300)]
    steps = iter(range(5))
    def check():
        if next(steps) == 4:
            raise InterruptedError()
    with pytest.raises(InterruptedError):
        match_lyrics(*args, check_cancel=check)


@pytest.mark.parametrize("corrupt", [True, False])
def test_worker_diagnostics_never_replace_global_timing(tmp_path, monkeypatch, corrupt):
    import json
    import sys
    from unittest.mock import Mock

    import numpy as np
    from scripts import align_local as worker

    lines = lyrics("skies", "trees")
    source, audio, output = tmp_path/"lyrics.json", tmp_path/"audio.wav", tmp_path/"alignment"
    coarse, model = tmp_path/"coarse.json", tmp_path/"model"
    model.mkdir()
    source.write_text(json.dumps(lines))
    audio.write_bytes(b"synthetic")
    coarse.write_text("{" if corrupt else json.dumps(heard("skies", "trees")))
    aligner = Mock()
    aligner.align.return_value.to_dict.return_value = {"segments": [
        {"text": "skies", "start": .4, "end": 1.2}, {"text": "trees", "start": 2.3, "end": 3.4}]}
    monkeypatch.setattr(worker, "load_aligner", lambda path: (aligner, {}))
    monkeypatch.setattr(worker, "alignment_provider", lambda: "fixture")
    monkeypatch.setattr(worker, "version", lambda _: "0")
    monkeypatch.setattr(worker, "executable", lambda name: name)
    monkeypatch.setattr(worker, "run", lambda args: np.zeros(64000, dtype="<f4").tobytes())
    monkeypatch.setenv("HF_HOME", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["align_local.py", str(audio), str(source), str(output),
                                     "--model", str(model), "--coarse-candidates", str(coarse)])
    worker.main()
    assert aligner.align.call_args.args[1] == "skies\ntrees"
    aligner.align_words.assert_not_called()
    assert json.loads((output/"candidates.json").read_text())[0]["startUs"] == 400000
    result = json.loads((output/"report.json").read_text())["coarse"]
    if corrupt:
        assert result == {"status": "fallback", "reason": "JSONDecodeError"}
    else:
        assert result["unmatched"] == 0
        assert json.loads((output/"matches.json").read_text())["lines"][0]["window"]["startUs"] == 0


def test_no_evidence_does_not_invent_times(tmp_path):
    from scripts.align_local import diagnose_windows
    import json

    file = tmp_path / "candidates.json"
    file.write_text(json.dumps(heard("123", "456")))
    report = diagnose_windows(lyrics("abc", "def"), file, 5_000_000, tmp_path)
    assert report["status"] == "fallback" and report["reason"] == "no-matched-windows"
    rows = json.loads((tmp_path / "matches.json").read_text())["lines"]
    assert all(row["window"] is None and row["score"] == 0 for row in rows)
