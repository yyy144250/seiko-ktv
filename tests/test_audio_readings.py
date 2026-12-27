import copy

import pytest

from kana_engine.audio_readings import check_audio, compare_readings, verify_candidates


def line():
    return dict(id="a", surface="明日は雨です", startUs=0, endUs=1_000_000, readings=[
        dict(start=0, end=2, reading="あす"), dict(start=3, end=4, reading="あめ")])


def heard(text="あしたはあめです", **scores):
    return [dict({"avg_logprob": -.18, "no_speech_prob": .01, "compression_ratio": 1.1},
                 text=text, **scores)]


def test_independent_kana_evidence_keeps_offsets_and_input():
    row = line()
    change, = compare_readings([row], heard("アシタハアメデス。"))
    assert change == dict(id="a", surface=row["surface"], start=0, end=2, word="明日",
                          before="あす", reading="あした", strong=False)
    assert row == line()
    assert not compare_readings([row], heard("あすはあめです"))
    assert not compare_readings([row], heard("明日は雨です"))
    assert not compare_readings([row], [])


@pytest.mark.parametrize("scores", [{"avg_logprob": -1}, {"no_speech_prob": .65}, {"compression_ratio": 3}])
def test_unreliable_segments_never_suggest(scores):
    assert not compare_readings([line()], heard(**scores))


def test_single_decode_is_never_enough():
    assert not compare_readings([line()], heard(avg_logprob=-.7))[0]["strong"]
    assert not compare_readings([line()], heard("あしたはあめです", no_speech_prob=.3))[0]["strong"]
    assert not compare_readings([line()], heard("あすはあまです"))[0]["strong"]


def test_no_overwrite_or_guessing_without_context():
    for key in ("confirmed", "readingsConfirmed"):
        assert not compare_readings([{**line(), key: True}], heard())
    for key in ("confirmed", "locked"):
        row = line()
        row["readings"][0][key] = True
        assert not compare_readings([row], heard())
    short = dict(line(), surface="明日", readings=line()["readings"][:1])
    assert not compare_readings([short], heard("あした"))
    # The same surrounding kana occur twice, so neither location is reliable.
    repeated = dict(line(), surface="かかかかか明日ははははは", readings=[dict(start=5,end=7,reading="あす")])
    assert not compare_readings([repeated, repeated], heard("かかかかかあしたははははは"*2))


def test_clip_boundaries_skip_invalid_and_mixed_lyrics_without_losing_neighbours():
    mixed = dict(id="b", surface="English", readings=[], startUs=1_000_000, endUs=2_000_000)
    rows = [line(), mixed, dict(line(), id="c", startUs=2_000_000, endUs=3_000_000),
            dict(line(), startUs=None), dict(line(), startUs=4_000_000, endUs=5_000_000)]
    original = copy.deepcopy(rows)
    clips = []

    def decode(clip):
        clips.append(len(clip))
        return heard()

    report = check_audio(rows, [0]*48_000, decode)
    assert report["checked"] == 2
    assert report["checkedIds"] == ["a", "c"]
    assert [c["id"] for c in report["changes"]] == ["a", "c"]
    assert clips == [20_000, 20_000]
    assert rows == original


def test_discovery_does_not_approve_even_a_familiar_word():
    row = dict(id="v", surface="うまれた理由をとう",
               readings=[dict(start=4, end=6, reading="りゆう")])
    change, = compare_readings([row], heard("うまれたわけをとうがい"))
    assert (change["word"], change["reading"], change["strong"]) == ("理由", "わけ", False)
    assert not compare_readings([row], heard("うまれたりゆうをとうがい"))
    assert not any(c["strong"] for c in compare_readings([row], heard("うまれたけをとうがい")))
    assert not compare_readings([row], heard("うまれたわけをとうがい", no_speech_prob=.8))
    assert not compare_readings([row], heard("うまれたわけをとうがい", avg_logprob=-.7))[0]["strong"]


def test_local_variant_must_be_unique_in_both_lyrics_and_audio():
    row = dict(id="v", surface="ここでうまれた理由をとう",
               readings=[dict(start=7, end=9, reading="りゆう")])
    other = dict(row, id="other")
    assert not compare_readings([row, other], heard("ここでうまれたりゆうをとうここでうまれたわけをとうがい"))
    assert not compare_readings([row], heard("ここでうまれたわけをとうここでうまれたりゆうをとうがい"))


def run_verification(*, word="星屑", timing=True, models=("m1", "m2"), scoring=None,
                     repeat="きみのかけらをみたよ", silent=False):
    import numpy as np

    row = dict(id="a", surface="きみの"+word+"をみたよ", startUs=0, endUs=1_500_000,
               readings=[dict(start=3, end=3+len(word), reading="ほしくず")])
    if timing:
        row["words"] = [dict(text=t, startUs=i*500_000, endUs=(i+1)*500_000)
                        for i, t in enumerate(("きみの", word, "をみたよ"))]
    pcm = np.full(24000, 0 if silent else .5, dtype=np.float32)
    report = check_audio([row], pcm, lambda clip: heard("きみのかけらをみたよ"))
    assert len(report["changes"]) == 1 and not report["changes"][0]["strong"]

    def backend(model):
        def score(clip, masked, left, right, before, candidate):
            assert left == "きみの" and right == "をみたよ"
            assert before == "ほしくず" and candidate == "かけら"
            assert not masked[8000:16000].any() and clip[8000:16000].all()
            assert bool(masked[:5000].any()) == timing
            if scoring:
                return scoring(model)
            return dict(margin=1.3, gain=1.1, candidateLogp=-.8)
        return lambda clip: heard(repeat), score

    return verify_candidates(report, [row], {"original":pcm}, models, backend)["changes"][0]


def test_arbitrary_kanji_do_not_control_acoustic_approval():
    # Same audio, timing and kana, different spellings (including supplementary code points).
    for word in ("星屑", "砂粒", "𠮷野"):
        result = run_verification(word=word)
        assert result["strong"] and result["reason"] == "supported"
        assert not result["retain"] and len(result["evidence"]) == 2


@pytest.mark.parametrize("options,reason", [
    ({"timing":False}, "no-word-time"),
    ({"models":["m1"]}, "incomplete"),
    ({"silent":True}, "incomplete"),
    ({"repeat":"きみのほしくずをみたよ"}, "disagreement"),
    ({"repeat":"むかんけい"}, "no-repeat"),
    ({"scoring":lambda m:dict(margin=2, gain=0, candidateLogp=-.1)}, "weak-audio"),
    ({"scoring":lambda m:dict(margin=2 if m=="m1" else -1, gain=1, candidateLogp=-1)}, "disagreement"),
    ({"scoring":lambda m:dict(margin=-2, gain=-1, candidateLogp=-3)}, "original"),
])
def test_inconclusive_or_contradictory_audio_keeps_original(options, reason):
    result = run_verification(**options)
    assert not result["strong"] and result["reason"] == reason
    assert result["retain"] == (reason == "original")


def test_word_time_mapping_rejects_stale_timing_and_merged_word():
    from kana_engine.audio_readings import _word_interval
    row = line()
    change = row["readings"][0]
    row["words"] = [dict(text="明日は", startUs=0, endUs=500000),
                    dict(text="雨です", startUs=500000, endUs=1000000)]
    assert _word_interval(row, change) is None
    row["words"][0]["text"] = "昨日"
    assert _word_interval(row, change) is None


def test_scoring_uses_control_and_rejects_invalid_probabilities():
    from kana_engine.reading_scores import _differences
    assert _differences([-3, -2], [-1, -1.5]) == {"margin":2, "gain":1.5, "candidateLogp":-1}
    with pytest.raises(ValueError):
        _differences([-2, -1], [float("nan"), -1])


def test_failure_of_cross_check_never_upgrades_remaining_votes():
    def check(model):
        if model == "m2":
            raise RuntimeError("decoder failed")
        return dict(margin=3, gain=3, candidateLogp=-.1)

    result = run_verification(models=["m1", "m2", "m3"], scoring=check)
    assert len(result["evidence"]) == 2
    assert result["reason"] == "incomplete" and not result["strong"]


def test_compound_recovered_from_audio_without_hints_and_scored_as_one_interval():
    import numpy as np
    row = dict(id="a", surface="こえよう星屑のなか", startUs=0, endUs=2_000_000,
               readings=[dict(start=4, end=5, reading="ほし"), dict(start=5, end=6, reading="くず")],
               words=[dict(text=t, startUs=i*500_000, endUs=(i+1)*500_000)
                      for i, t in enumerate(("こえよう", "星", "屑", "のなか"))])
    pcm = np.ones(32000, dtype=np.float32)

    def decode(_):
        return heard("こえよかけらのなか")

    report = check_audio([row], pcm, decode, lookup=lambda *_: {})
    change, = report["changes"]
    assert (change["word"], change["before"], change["reading"]) == ("星屑", "ほしくず", "かけら")
    assert not change["strong"]

    def score(clip, masked, left, right, before, candidate):
        assert (left, right, before, candidate) == ("こえよう", "のなか", "ほしくず", "かけら")
        assert not masked[8000:24000].any() and masked[30000]
        return dict(margin=2, gain=1, candidateLogp=-.5)

    verify_candidates(report, [row], {"original": pcm}, ["one", "two"], lambda _: (decode, score))
    assert change["strong"] and change["evidence"][0]["vote"] == "candidate"
    assert not check_audio([row], pcm, lambda _: heard("こえようほしくずのなか"))["changes"]
    assert not check_audio([row], pcm, lambda _: decode(None)*2)["changes"]
    row["readings"][1]["locked"] = True
    assert not check_audio([row], pcm, decode)["changes"]


def test_two_tracks_from_one_decoder_do_not_overrule_an_unclear_second_decoder():
    from kana_engine.audio_readings import _decision
    evidence = [dict(model=model, track=track, vote="candidate" if model == "a" else "unclear",
                     margin=3, gain=2, candidateLogp=-.3)
                for model in ("a", "b") for track in ("vocals", "original")]
    assert _decision(evidence, 4, True, "ほうまつ", "うたがた") == "no-repeat"
    evidence[-1]["vote"] = "candidate"
    assert _decision(evidence, 4, True, "あめ", "あま") == "supported"
