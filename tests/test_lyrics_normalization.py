from copy import deepcopy
from itertools import product

import pytest

from kana_engine.lyrics_normalization import line_similarity, normalize_lines, normalize_text, similarity
from scripts.evaluate_accuracy import edits


@pytest.mark.parametrize("surface,key", [
    ("  ＡｂＣ-１２３ 星！", "abc123星"), ("ｶﾞｰﾃﾞﾝ、ガーデン。", "がーでんがーでん"),
    ("カ\u3099ぜ", "がぜ"), ("「…」♪", ""), ("", ""), ("ABC / あいう", "abcあいう"),
])
def test_comparison_key(surface, key):
    assert normalize_text(surface) == key


def test_occurrences_manual_offsets_and_dictionary():
    lines = [{"id": "a", "surface": "㍍明日東京", "readings": [
        {"start": 1, "end": 3, "reading": "あす"},
        {"start": 1, "end": 3, "reading": "アシタ", "confirmed": True}]},
        {"id": "b", "surface": "㍍明日東京", "paragraphBreakBefore": True},
        {"id": "c", "surface": "メートル あした とうきょう"}]
    before = deepcopy(lines)
    a, b, c = normalize_lines(lines)
    assert lines == before
    assert a["normalizedKana"] == "めーとるあしたとうきょう"
    assert line_similarity(a, c) == 1
    assert a["surface"] == b["surface"] == lines[0]["surface"]
    assert (a["id"], b["id"], b["originalIndex"], b["paragraphBreakBefore"]) == ("a", "b", 1, True)


def test_empty_and_single_character():
    assert similarity("", "") == similarity("あ", "") == similarity("あ", "う") == 0
    assert similarity("あ", "あ") == 1
    assert similarity("あ", "あか") == .5


def test_distance_matches_reference():
    values = ["".join(chars) for n in range(1, 5) for chars in product("あb", repeat=n)]
    values.append("春夏" * 45)
    for left, right in product(values, repeat=2):
        assert similarity(left, right) == pytest.approx(1 - edits(left, right) / max(len(left), len(right)))
