import copy

import numpy as np
import pytest

from kana_engine.audio_readings import _recover, check_audio, verify_candidates
from kana_engine.reading_hints import candidate_lookup, load_hints


def lyric(word="理想", reading="りそう"):
    return dict(id="a", surface="ほら"+word+"はね", startUs=0, endUs=1_500_000,
                readings=[dict(start=2, end=2+len(word), reading=reading)])


def heard(text, quality=-.3):
    return [dict(text=text, avg_logprob=quality, no_speech_prob=.01, compression_ratio=1.0)]


def test_dictionary_spelling_and_okurigana():
    lookup = candidate_lookup([], {})
    row = lyric("明日", "あす")
    assert lookup(row, row["readings"][0])["あした"] == "unidic"
    row = dict(lyric("行", "い"), surface="ほら行く")
    options = lookup(row, row["readings"][0])
    assert "ゆ" in options and "ゆく" not in options
    row = lyric()
    assert "ひかり" not in lookup(row, row["readings"][0])


def test_validate_bundled_supplement():
    hints = load_hints()
    assert "わけ" in hints["理由"]
    assert "ひかり" in hints["理想"]


def test_missing_supplement_does_not_disable_dictionary(monkeypatch, tmp_path):
    monkeypatch.setattr("kana_engine.reading_hints.resource_root", lambda: tmp_path)
    with pytest.warns(RuntimeWarning, match="Skipping optional"):
        lookup = candidate_lookup([])
    row = lyric("明日", "あす")
    assert lookup(row, row["readings"][0])["あした"] == "unidic"


@pytest.mark.parametrize("text", [
    "理想\tひかり\n理想\tゆめ", "理想\tひかり ひかり", "理想\t", "理想\t光", "理想\tヒカリ", "理想 ひかり"
])
def test_reject_invalid_rows(text, tmp_path):
    path = tmp_path/"hints.tsv"
    path.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError):
        load_hints(path)


def test_short_context_can_use_an_auxiliary_hint_but_requires_sound():
    row = lyric()
    lookup = candidate_lookup([row])
    assert not _recover([row], "ほらひかりはよ", candidate_lookup([], {}), set(), False)
    item, = _recover([row], "ほらひかりはよ", lookup, set(), False)
    assert item["hint"] == "supplement" and item["reading"] == "ひかり" and not item["strong"]
    assert not _recover([row], "ほらりそうはね", lookup, set(), False)
    assert not _recover([row], "", lookup, set(), False)
    assert not _recover([row], "ほらひかりはよ", lookup, {("a", 2)}, False)
    assert not _recover([dict(row, confirmed=True)], "ほらひかりはよ", lookup, set(), False)
    assert not _recover([row, dict(row, id="b")], "ほらひかりはよ", lookup, set(), False)


def test_confirmed_hint_stays_local_and_does_not_replace_a_different_occurrence():
    prior = dict(lyric("星屑", "かけら"), id="prior", readingsConfirmed=True)
    new = lyric("星屑", "ほしくず")
    snapshot = copy.deepcopy(new)
    lookup = candidate_lookup([prior, new], {})
    item, = _recover([new], "ほらかけらはよ", lookup, set(), False)
    assert item["hint"] == "confirmed" and not item["strong"]
    assert not _recover([new], "ほらかけらはよ", candidate_lookup([new], {}), set(), False)
    assert new == snapshot


def test_low_quality_group_recovers_from_original_even_without_supplement():
    primary, original = np.full(24000, .25), np.full(24000, .5)
    row = lyric()
    row["words"] = [dict(text=t,startUs=i*500000,endUs=(i+1)*500000)
                    for i,t in enumerate(("ほら","理想","はね"))]
    def decode(pcm):
        return heard("ふめい", -.95) if pcm[0] == .25 else heard("ほらひかりはね")
    for supplement in [{}, {"理想": ("ひかり",)}]:
        result = check_audio([row], primary, decode, lookup=candidate_lookup([], supplement), original=original)
        item, = result["changes"]
        assert item["reading"] == "ひかり" and item["retry"] and not item["strong"]
        assert item["hint"] == ("supplement" if supplement else None)
        def backend(model):
            return decode, lambda *args: dict(margin=2., gain=.1, candidateLogp=-.5)
        verify_candidates(result, [row], {"vocals":primary, "original":original}, ["m"], backend)
        assert not item["strong"] and item["reason"] == "weak-audio"
