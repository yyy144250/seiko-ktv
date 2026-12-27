import pytest

from kana_engine.mora import absolute_intervals, baseline, guarded_timing, mora_sequence


def test_contract_small_kana_and_preserve_source_groups():
    seq = mora_sequence({"surface": "きょう、サッカー ん", "readings": []})
    assert [m.kana for m in seq] == ["きょ", "う", "さ", "っ", "か", "ー", "ん"]
    assert (seq[0].group, seq[0].last_group) == (0, 1)
    assert [m.phones for m in seq] == [
        ("ky", "o"), ("u",), ("s", "a"), ("cl",), ("k", "a"), ("a",), ("N",)]
    with pytest.raises(ValueError):
        mora_sequence({"surface": "ー", "readings": []})
    with pytest.raises(ValueError):
        mora_sequence({"surface": "朝", "readings": []})


def test_ruby_uses_review_reading_and_baseline_word_pauses():
    line = {"surface": "空は", "startUs": 1000000, "endUs": 2300000,
            "readings": [{"start": 0, "end": 1, "reading": "そら"}],
            "words": [{"text": "空", "startUs": 1000000, "endUs": 1800000},
                      {"text": "は", "startUs": 2000000, "endUs": 2300000}]}
    seq = mora_sequence(line, {1: "わ"})
    assert [m.kana for m in seq] == ["そ", "ら", "わ"]
    assert baseline(line, seq) == ("words", [(1000000, 1400000), (1400000, 1800000), (2000000, 2300000)])
    assert baseline({**line, "words": []}, seq)[0] == "estimated"


def test_timing_uses_audio_offset_and_rejects_missing_and_overlapping_phones():
    seq = mora_sequence({"surface": "かい", "readings": []})
    labels = ["k", "a", "i"]
    spans = [(0, .1), (.1, .3), (.4, .8)]
    result = absolute_intervals(seq, labels, spans, 22050, 44100, 44100)
    assert [(x["startUs"], x["endUs"]) for x in result] == [(500000, 800000), (900000, 1300000)]
    for bad in (spans[:-1], [*spans[:2], (.2, .6)], [*spans[:2], (.3, 1.1)], [*spans[:2], (.3, float("nan"))]):
        with pytest.raises(ValueError):
            absolute_intervals(seq, labels, bad, 22050, 44100, 44100)
    with pytest.raises(ValueError):
        absolute_intervals(seq, labels[::-1], spans, 0, 44100, 44100)


def test_guard_keeps_line_edges_and_interpolates_around_outlier_without_mutating_input():
    rows = []
    for i in range(4):
        row = {}
        for prefix, shift in [("old", 0), ("repeat", 110000), ("tight", 90000), ("", 100000)]:
            for edge, t in [("StartUs", i*500000), ("EndUs", (i+1)*500000)]:
                row[prefix+edge if prefix else edge[0].lower()+edge[1:]] = t + shift
        rows.append(row)
    rows[2]["tightStartUs"] = 800000
    result = guarded_timing(rows, 0, 2000000)
    assert [x["safeStartUs"] for x in result] == [0, 600000, 1100000, 1600000]
    assert result[2]["fallback"] == "裁剪敏感"
    assert result[-1]["safeEndUs"] == 2000000
    assert all(x["safeEndUs"] <= y["safeStartUs"] for x, y in zip(result, result[1:]))
    assert all("safeStartUs" not in x for x in rows)


def test_multi_mora_glyph_holds_fill_during_a_rest():
    from kana_engine.ass import AssRenderer, event, header
    from kana_engine.runtime import resource_root

    font = resource_root() / "resources/fonts/NotoSansCJKjp-Regular.otf"
    with AssRenderer(font) as renderer:
        x, y, w, h = renderer.measure("日本語", 96, 3)
        script = header(640, 360, renderer.family, 96, 3)
        script += event("日本語", 50, 60, 96, 0, 300, "#FFD950FF", curve=[[0, 30, 1], [80, 190, 2]],
                        bounds=(50+x, 60+y, w, h))

        def yellow(ms):
            return sum(int(b.sum()) for _, _, b, c in renderer.images(script, 640, 360, ms) if c == 0xffd95000)

        assert yellow(0) == 0 < yellow(150) < yellow(300) == yellow(600) < yellow(1250) < yellow(2000)


def test_offline_decoder_preserves_order_and_can_skip_silence():
    import numpy as np
    from kana_engine.sofa import _decode

    ids = np.array([0, 1, 0, 2, 0])
    logits = np.full((30, 3), -20, dtype=np.float32)
    logits[:15, 1] = 0
    logits[15:, 2] = 0
    edges = np.zeros(30, dtype=np.float32)
    edges[14] = 1
    decoded = _decode(ids, logits, edges)
    assert [p[0] for p in decoded] == [1, 3]
    assert 13 <= decoded[0][2] == decoded[1][1] <= 16
    with pytest.raises(ValueError):
        _decode(ids, logits[:1], edges[:1])


def test_model_install_rejects_corruption_and_keeps_previous_file(tmp_path, monkeypatch):
    from contextlib import nullcontext
    from hashlib import sha256
    from io import BytesIO
    import sys
    from types import SimpleNamespace
    from zipfile import ZipFile
    from kana_engine import sofa_model as model

    weights = b"test weights" * 100
    monkeypatch.setattr(model, "SIZE", len(weights))
    monkeypatch.setattr(model, "SHA256", sha256(weights).hexdigest())
    path = model.model_path(tmp_path)
    path.parent.mkdir()
    path.write_bytes(b"0" * len(weights))
    assert not model.installed(tmp_path)

    def download(data):
        archive = BytesIO()
        with ZipFile(archive, "w", compression=8) as z:
            z.writestr(model.MODEL + "/model.ckpt", data)
        response = SimpleNamespace(raise_for_status=lambda: None, iter_content=lambda _: [archive.getvalue()])
        monkeypatch.setitem(sys.modules, "requests", SimpleNamespace(get=lambda *a, **kw: nullcontext(response)))
        model.install(tmp_path)

    with pytest.raises(ValueError, match="校验"):
        download(b"1" * len(weights))
    assert path.read_bytes() == b"0" * len(weights)
    download(weights)
    assert model.installed(tmp_path)
    assert list(path.parent.iterdir()) == [path]


def test_direct_moras_use_one_complete_crop_and_do_not_reuse_guarded_curves():
    import json
    from scripts.align_mora import timing_proposal
    from scripts.export_review import review_fill_moras, review_overlays

    line = dict(id="a", surface="あい", startUs=0, endUs=2000000, readings=[], translation="译文")
    rows = [dict(group=i, lastGroup=i, kana=k, fallback="裁剪敏感",
                 tightStartUs=i*1000000, tightEndUs=i*1000000+500000,
                 startUs=i*1000000, endUs=i*1000000+600000,
                 repeatStartUs=i*1000000, repeatEndUs=i*1000000+700000)
            for i, k in enumerate("あい")]
    rows[1]["tightEndUs"] = 1000100
    data = timing_proposal(line, rows)
    assert data["directCurves"] == [[[0, 60, 1]], [[100, 160, 1]]]
    line["mora"] = dict(data, key=json.dumps(["あい", [], 0, 2000000]))
    review = dict(lines=[line], moraMode="direct", showTranslation=True)
    assert review_fill_moras(review) == {"a": data["directCurves"]}
    assert review_overlays(review) == {"a": {"translation": "译文"}}
    assert not review_fill_moras(dict(review, moraMode="guarded"))
    assert not review_fill_moras(dict(review, moraEnabled=False))
    assert not review_overlays(dict(review, showTranslation=False))
    line["endUs"] -= 1
    assert not review_fill_moras(review)


def test_sofa_phrase_cut_respects_words_reading_ranges_and_pause(monkeypatch):
    from scripts.align_mora import align_phrases, split_phrases
    from kana_engine import sofa
    line = dict(id="a", surface="あい山", startUs=0, endUs=2000000,
                readings=[dict(start=2, end=3, reading="やま")],
                words=[dict(text="あい", startUs=0, endUs=700000),
                       dict(text="山", startUs=1400000, endUs=2000000)])
    first, second = split_phrases(line)
    assert first["readings"] == [] and second["readings"][0]["start"] == 0
    assert first["endUs"] == 700000 and second["startUs"] == 1400000
    assert len(split_phrases(dict(line, readings=[dict(start=1, end=3, reading="いやま")]))) == 1

    def infer(model, audio, part, tagger):
        a, b = part["startUs"], part["endUs"]
        return {"moras": [dict(group=i, lastGroup=i, kana=k, fallback=None,
                               safeStartUs=a, safeEndUs=b, tightStartUs=a, tightEndUs=b)
                          for i, k, a, b in [(0, "あ", a, 300000), (1, "い", 300000, b)]
                          ] if a == 0 else [dict(group=0, lastGroup=0, kana="やま", fallback=None,
                                                 safeStartUs=a, safeEndUs=b, tightStartUs=a, tightEndUs=b)]}

    monkeypatch.setattr(sofa, "compare_crops", infer)
    proposal = align_phrases(None, None, line, None)
    assert proposal["directCurves"] == proposal["curves"] == [[[0, 30, 1]], [[30, 70, 1]], [[140, 200, 2]]]


def test_rounding_short_direct_mora_never_borrows_a_neighbours_tick():
    from scripts.align_mora import curves
    line = dict(surface="あい", readings=[], startUs=0, endUs=1000000)
    rows = [dict(group=0, lastGroup=0, kana="あ", startUs=0, endUs=990000),
            dict(group=1, lastGroup=1, kana="い", startUs=996000, endUs=999000)]
    assert curves(line, rows, ("startUs", "endUs"), round_short=True) == [[[0, 99, 1]], [[99, 100, 1]]]
    rows[0]["endUs"] = 996000
    with pytest.raises(ValueError):
        curves(line, rows, ("startUs", "endUs"), round_short=True)
