from copy import deepcopy

import numpy as np
import pytest

from kana_engine.vocal_location import align_located, audible, plan_locations


def line(index, text, start=10_000_000):
    return dict(id=str(index), surface=text, startUs=start, endUs=start+1_000_000)


def segment(*parts, start=1_000_000):
    words = [dict(text=s, startUs=start+i*1_000_000, endUs=start+i*1_000_000+800_000)
             for i, s in enumerate(parts)]
    return dict(id=str(start), surface="".join(parts), startUs=start, endUs=words[-1]["endUs"], words=words)


def test_locate_shared_segment_far_outside_import_without_using_estimated_splits():
    lines = [line(1, "あかいそら"), line(2, "しろいくも", 11_000_000)]
    heard = segment("あかい", "そら", "しろいくも")
    before = deepcopy(lines)
    first, second = plan_locations(lines, [heard], 13_000_000)["lines"]
    assert first["search"] == dict(startUs=1_000_000, endUs=2_800_000)
    assert second["search"] == dict(startUs=3_000_000, endUs=3_800_000)
    assert lines == before


def test_pause_beyond_exact_lyric_does_not_extend_shared_window():
    lines = [line(1, "あかいそら"), line(2, "しろいくも", 11_000_000)]
    heard = segment("あかいそら", "しろいくも", "あ")
    heard["words"][-1]["startUs"] += 400_000
    second = plan_locations(lines, [heard], 13_000_000)["lines"][1]
    assert second["search"]["endUs"] == 2_800_000


@pytest.mark.parametrize('reason', ['repeat', 'no-words', 'stretched', 'quiet', 'enhanced', 'gap'])
def test_no_placement_from_weak_or_ambiguous_anchors(reason):
    lines = [line(1, "あかいそら")]
    heard = segment("あかい", "そら")
    if reason == 'repeat':
        lines.append(line(2, "あかいそら", 11_000_000))
    if reason == 'no-words':
        del heard["words"]
    if reason == 'stretched':
        heard["words"][-1]["endUs"] = heard["endUs"] = 9_000_000
    if reason == 'quiet':
        heard["scores"] = {"no_speech_prob": .95}
    if reason == 'enhanced':
        lines[0]["words"] = [dict(text="あかいそら", startUs=10_000_000, endUs=11_000_000)]
    if reason == 'gap':
        heard["words"][-1]["startUs"] = 7_000_000
        heard["words"][-1]["endUs"] = heard["endUs"] = 8_000_000
    assert all("search" not in r for r in plan_locations(lines, [heard], 13_000_000)["lines"])


def test_explicit_break_and_acoustic_guard():
    before = dict(line(1, "あかいそら", 1_000_000), endMarker=True)
    after = dict(line(2, "しろいくも", 6_000_000), paragraphBreakBefore=True)
    matches = plan_locations([before, after], [segment("あかい", "そら")], 8_000_000)
    assert matches["lines"][0]["search"]["endUs"] == 2_000_000
    samples = np.full(16000*6, .15)
    assert audible(samples, 0, 6_000_000)
    samples[16000:80000] = 0
    assert not audible(samples, 0, 6_000_000)
    assert not audible(samples, 1_000_000, 4_000_000)


def test_asr_bounds_are_not_published_as_lyrics_and_silent_alignment_is_rejected():
    lines = [line(1, "あかいそら")]
    report = plan_locations(lines, [segment("あかいそら")], 12_000_000)

    class Model:
        def align_words(self, pcm, windows, **kwargs):
            assert windows == [dict(text="あかいそら", start=1, end=1.8)]
            return self

        def to_dict(self):
            return dict(segments=[dict(text="あかいそら", start=1.2, end=1.7,
                                       words=[dict(word="あかいそら", start=1.2, end=1.7)])])

    _, accepted = align_located(Model(), np.ones(16000*12), lines, report)
    assert accepted[0]["startUs"] == 1_200_000
    _, rejected = align_located(Model(), np.zeros(16000*12), lines, report)
    assert "startUs" not in rejected[0]


def test_overlap_guard_preserves_voiced_tails_but_allows_moving_a_whole_section():
    from kana_engine.vocal_location import clips_voice, voice_frames
    samples = np.ones(16000*8, dtype=np.float32)
    source = dict(startUs=0, endUs=4_000_000)
    shortened = dict(startUs=0, endUs=2_000_000)
    assert clips_voice(voice_frames(samples), source, shortened)
    assert not clips_voice(voice_frames(samples), source, dict(startUs=5_000_000, endUs=7_000_000))
    samples[32000:] = 0
    assert not clips_voice(voice_frames(samples), source, shortened)
    assert clips_voice(voice_frames(samples), source, dict(startUs=0, endUs=400_000))


def test_word_boundary_pauses_during_quiet_dip_without_changing_lyric_or_sentence():
    from kana_engine.vocal_location import preserve_pauses
    active = np.ones(80, dtype=bool)
    cue = dict(startUs=0, endUs=4_000_000, words=[
        dict(text="あ", startUs=0, endUs=1_000_000),
        dict(text="い", startUs=1_000_000, endUs=4_000_000)])
    before = deepcopy(cue)
    active[24:36] = False
    preserve_pauses(active, cue)
    assert cue == before
    active[24:60] = False
    preserve_pauses(active, cue)
    assert cue["words"][0]["endUs"] == 1_200_000
    assert cue["words"][1]["startUs"] == 3_000_000
    cue["words"][0]["endUs"] = 1_000_000
    preserve_pauses(active, cue)
    assert cue["words"][0]["endUs"] == 1_000_000
    assert cue["endUs"] == 4_000_000


def test_separated_voice_pickup_requires_both_text_anchors_and_a_breath():
    from kana_engine.vocal_location import check_vocal_gaps
    pcm = np.zeros(12*16000, dtype=np.float32)
    pcm[2*16000:5*16000] = .3
    pcm[84000:9*16000] = .25
    pcm[10*16000:11*16000] = .35
    lines = [line(1, "そら", 9_000_000), line(2, "とおく あぁ…しろいくも")]
    heard = [segment("とおく", start=2_000_000), segment("しろいくも", start=10_000_000)]
    original = deepcopy(lines)

    def locate(data, source=lines):
        # A corrected previous end exposes the true uncaptioned gap.
        candidates = [dict(endUs=1_000_000), {}]
        check_vocal_gaps(pcm, source, data, candidates)
        return candidates[-1]

    cue = locate(heard)
    assert cue["pickup"] and cue["startUs"] == 2_000_000
    assert "".join(w["text"] for w in cue["words"]) == lines[-1]["surface"]
    assert cue["words"][-2]["endUs"] == 9_000_000
    assert locate(heard[:1]).keys() == {"gapUs"}
    assert locate(heard, [dict(lines[0], endMarker=True), lines[1]]) == {}
    assert locate(heard, [lines[0], dict(lines[1], words=heard[-1]["words"])]) == {}
    pcm[5*16000:84000] = .25
    assert locate(heard).keys() == {"gapUs"}
    pcm[:] = 0
    assert locate(heard) == {}
    assert lines == original
