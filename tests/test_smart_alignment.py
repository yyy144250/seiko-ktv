import json
import sys
from unittest.mock import Mock

import numpy as np
import pytest

from kana_engine.lyrics_matching import match_lyrics
from kana_engine.smart_alignment import align_slice, smart_align, partitions


def fixture():
    lines = [dict(id=str(i), surface=s) for i, s in enumerate(["red", "blue"])]
    cues = [dict(**line, startUs=i*6_000_000+1_000_000, endUs=i*6_000_000+2_000_000)
            for i, line in enumerate(lines)]
    return np.zeros(160000, dtype="<f4"), lines, cues, match_lyrics(lines, cues, 10_000_000)["lines"]


def result(*texts, bad=False):
    segments = [dict(text=text, start=i+.6, end=i+1.3,
                     words=[dict(word=text, start=i+.6, end=i+(.6 if bad else 1.3))])
                for i, text in enumerate(texts)]
    value = Mock()
    value.to_dict.return_value = {"segments": segments}
    return value


def test_padded_crops_offset_words_and_respect_line_ids():
    pcm, lines, _, matches = fixture()
    model = Mock()
    model.align_words.side_effect = [result("red"), result("blue")]
    segments, trace = smart_align(model, pcm, lines, matches)
    assert trace["mode"] == "segmented"
    assert len(trace["partitions"]) == model.align_words.call_count == 2
    assert model.align_words.call_args.args[1][0]["start"] == pytest.approx(.6)
    assert segments[1]["start"] == segments[1]["words"][0]["start"] == 7
    assert not model.align.called
    with pytest.raises(ValueError):
        align_slice(model, pcm, lines, 0, 10_000_000, matches[::-1])


def test_ambiguous_or_weak_anchors_trigger_global():
    pcm, lines, _, rows = fixture()
    rows[1]["normalizedKana"] = rows[0]["normalizedKana"]
    assert not partitions(rows, 10_000_000)
    model = Mock()
    model.align.return_value = result("red", "blue")
    segments, trace = smart_align(model, pcm, lines, rows)
    assert trace["mode"] == "global-fallback"
    assert [s["text"] for s in segments] == ["red", "blue"]
    assert not model.align_words.called


def test_two_retries_with_alternate_keep_better_result_and_original_diagnostics():
    pcm, lines, _, rows = fixture()
    model = Mock()
    model.align_words.side_effect = [result("red", bad=True), result("blue")]
    model.align.side_effect = [result("red", bad=True), result("red", "blue")]
    segments, trace = smart_align(model, pcm, lines, rows, np.ones_like(pcm))
    attempts = trace["attempts"]
    assert [r["kind"] for r in attempts] == ["local", "expanded", "merged", "local"]
    assert attempts[2]["selected"] and attempts[2]["alternate"]
    assert "zero-duration-token" in attempts[0]["candidates"][0]["issues"]
    assert model.align.call_args.args[0].min() == 1
    assert segments[0]["words"][0]["end"] == 1.3


def test_no_improvement_keeps_first_attempt():
    pcm, lines, _, rows = fixture()
    model = Mock()
    model.align_words.side_effect = [result("red", bad=True), result("blue")]
    model.align.side_effect = [result("red", bad=True), RuntimeError()]
    _, trace = smart_align(model, pcm, lines, rows)
    assert trace["attempts"][0]["selected"]
    assert "zero-duration-token" in trace["issues"][0]


def test_global_failure_returns_manual_and_cancel_does_not_retry():
    pcm, lines, _, rows = fixture()
    model = Mock()
    model.align_words.side_effect = ValueError()
    model.align.side_effect = RuntimeError()
    segments, trace = smart_align(model, pcm, lines, rows)
    assert segments == [None, None] and trace["mode"] == "manual"
    assert [a["kind"] for a in trace["attempts"]] == ["local", "expanded", "merged"] * 2 + ["global"]
    assert all("missing-time" in flags for flags in trace["issues"])
    with pytest.raises(InterruptedError):
        smart_align(model, pcm, lines, rows, check_cancel=Mock(side_effect=InterruptedError()))
    assert model.align.call_count == 5


def test_script_smart_flag_reuses_one_loaded_model(tmp_path, monkeypatch):
    from scripts import align_local as worker
    pcm, lines, cues, _ = fixture()
    for name, value in [("lyrics", lines), ("asr", cues)]:
        (tmp_path/f"{name}.json").write_text(json.dumps(value))
    audio = tmp_path/"audio.wav"
    audio.write_bytes(b"pcm")
    model = Mock()
    model.align_words.side_effect = [result("red"), result("blue")]
    load = Mock(return_value=(model, {}))
    monkeypatch.setattr(worker, "load_aligner", load)
    monkeypatch.setattr(worker, "decode_audio", lambda _: pcm)
    monkeypatch.setattr(worker, "alignment_provider", lambda: "test")
    monkeypatch.setattr(worker, "version", lambda _: "test")
    monkeypatch.setenv("HF_HOME", str(tmp_path))
    output = tmp_path/"out"
    monkeypatch.setattr(sys, "argv", ["align_local.py", str(audio), str(tmp_path/"lyrics.json"), str(output),
                                    "--model", str(tmp_path), "--smart", "--coarse-candidates", str(tmp_path/"asr.json")])
    worker.main()
    load.assert_called_once()
    assert json.loads((output/"report.json").read_text())["mode"] == "segmented"
    assert json.loads((output/"candidates.json").read_text())[1]["startUs"] == 7_000_000


def test_refine_range_loads_once_and_keeps_absolute_times(tmp_path, monkeypatch):
    from scripts import align_local, refine_line
    from kana_engine import asr
    pcm, lines, _, _ = fixture()
    model = Mock()
    model.align.side_effect = [result("red"), result("blue")]
    load = Mock(return_value=(model, {}))
    monkeypatch.setitem(sys.modules, "align_local", align_local)
    monkeypatch.setattr(asr, "load_aligner", load)
    monkeypatch.setattr(align_local, "decode_audio", lambda _: pcm)
    request = tmp_path/"request.json"
    request.write_text(json.dumps({"audio": "fake.wav", "model": str(tmp_path),
                                   "groups": [{"lines": [line], "startUs": 5_000_000*i, "endUs": 5_000_000*(i+1)}
                                              for i, line in enumerate(lines)]}))
    monkeypatch.setattr(sys, "argv", ["refine_line.py", str(request)])
    refine_line.main()
    load.assert_called_once()
    assert model.align.call_count == 2
    cues = json.loads((tmp_path/"proposal.json").read_text())
    assert [cue["id"] for cue in cues] == ["0", "1"]
    assert cues[1]["startUs"] == cues[1]["words"][0]["startUs"] == 5_600_000

def test_total_failure_in_one_partition_preserves_its_neighbour():
    pcm, lines, _, rows = fixture()
    model = Mock()
    model.align_words.side_effect = [RuntimeError(), result("blue")]
    model.align.side_effect = RuntimeError()
    segments, trace = smart_align(model, pcm, lines, rows)
    assert trace["mode"] == "manual"
    assert segments[0] is None and segments[1]["start"] == 7
    assert "missing-time" in trace["issues"][0]
    assert "missing-time" not in trace["issues"][1]


@pytest.mark.parametrize("stretch", [False, True])
def test_recover_shared_chorus_after_instrumental_break(stretch):
    from kana_engine.alignment_quality import needs_local_check
    from kana_engine.smart_alignment import smart_candidates
    pcm, lines, _, rows = fixture()
    for row in rows:
        row.update(window=dict(startUs=7_000_000, endUs=9_000_000), source="asr-2:1",
                   score=.9, issues=["shared-window", "ambiguous-repeat"])
    initial = result("red", "blue").to_dict()["segments"]
    if stretch:
        initial[0]["end"] = 7.5
        initial[0]["words"] += [dict(start=7, end=7.5, word="d")]
        initial[1].update(start=8, end=8.8, words=[dict(start=8, end=8.8, word="blue")])
    else:
        initial[0]["words"] = [dict(start=.6, end=.6, word="r")]*4
    assert needs_local_check(smart_candidates(lines, initial, 10_000_000))
    model = Mock()
    model.align.return_value = result("red", "blue")
    segments, trace = smart_align(model, pcm, lines, rows, initial=initial)
    assert trace["mode"] == "global-repaired"
    attempt, = trace["attempts"]
    assert attempt["kind"] == "window-recovery" and attempt["selected"]
    assert attempt["rows"] == [0, 2]
    assert [s["start"] for s in segments] == [6.6, 7.6]
    assert segments[0]["words"][0]["start"] == 6.6
    assert "ambiguous-repeat" in trace["issues"][0]
    assert not needs_local_check(smart_candidates(lines, segments, 10_000_000))
    assert not model.align_words.called


def test_window_recovery_preserves_neighbours_and_rejects_weak_or_collapsed_retry():
    pcm, lines, _, rows = fixture()
    original = result("red", "blue").to_dict()["segments"]
    model = Mock()
    model.align.return_value = result("blue", bad=True)
    segments, trace = smart_align(model, pcm, lines, rows, initial=original)
    assert trace["attempts"][0]["rows"] == [1, 2]
    assert segments == original
    rows[1]["score"] = .6
    segments, trace = smart_align(model, pcm, lines, rows, initial=original)
    assert segments == original and not trace["attempts"]
