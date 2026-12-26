import json
import sys
from unittest.mock import Mock

import numpy as np
import pytest

from kana_engine.asr import transcription_options
from kana_engine.asr_cache import cache_identity, cached_transcription
from scripts import transcribe_local as script


def identity():
    return cache_identity("a"*64, "b"*64, "turbo", "rev", {"weights": "f"*64},
                          {"provider": "mlx-whisper", "providerVersion": "1", "device": "gpu"},
                          transcription_options("mlx"), None)


@pytest.mark.parametrize("key", list(identity()))
def test_all_inputs_invalidate(tmp_path, key):
    infer = Mock(return_value={"segments": []})
    cached_transcription(tmp_path, identity(), infer)
    assert cached_transcription(tmp_path, identity(), infer)[1]["hit"]
    changed = identity()
    if key == "backend":
        changed[key]["provider"] = "faster-whisper"
    else:
        changed[key] = "changed"
    assert not cached_transcription(tmp_path, changed, infer)[1]["hit"]
    assert infer.call_count == 2


def test_partial_or_modified_cache_recomputed(tmp_path):
    infer = Mock(return_value={"segments": [{"text": "ok"}]})
    cached_transcription(tmp_path, identity(), infer)
    file, = tmp_path.iterdir()
    data = json.loads(file.read_text())
    data["result"]["segments"][0]["text"] = "edited"
    for invalid in ("{", "null", json.dumps(data)):
        file.write_text(invalid)
        result, report = cached_transcription(tmp_path, identity(), infer)
        assert not report["hit"] and result == infer.return_value
    assert infer.call_count == 4


def test_failed_inference_or_device_fallback_not_cached(tmp_path):
    with pytest.raises(RuntimeError):
        cached_transcription(tmp_path, identity(), Mock(side_effect=RuntimeError()))
    result = {"segments": [], "device": {"device": "cpu"}}
    assert cached_transcription(tmp_path, identity(), lambda: result)[1]["skipped"] == "device-changed"
    assert not list(tmp_path.iterdir())


def test_transcribe_preserves_words_and_reuses_raw(tmp_path, monkeypatch):
    model = tmp_path / "model"
    model.mkdir()
    audio = tmp_path / "audio.wav"
    audio.write_bytes(b"fixture")
    monkeypatch.setenv("HF_HOME", str(tmp_path))
    monkeypatch.setattr(script, "executable", lambda name: name)
    monkeypatch.setattr(script, "run", lambda args: np.zeros(16000, dtype="<f4").tobytes())
    monkeypatch.setattr(script, "runtime_report", lambda: {"provider": "mlx-whisper", "device": "gpu"})
    monkeypatch.setattr(script, "asr_backend", lambda: "mlx")
    scores = dict(avg_logprob=-.2, no_speech_prob=.1, compression_ratio=1.1)
    raw = {"segments": [dict(id=3, start=.1, end=.9, text="海", **scores,
                             words=[dict(word="海", start=.15, end=.899999, probability=.84)])]}
    infer = Mock(return_value=(raw, transcription_options("mlx")))
    monkeypatch.setattr(script, "transcribe_pcm", infer)
    for index in range(2):
        output = tmp_path / str(index)
        monkeypatch.setattr(sys, "argv", ["transcribe_local.py", str(audio), str(output), "--model",
                                        str(model), "--coarse-cache", str(tmp_path/"cache"),
                                        "--video-sha256", "d"*64])
        script.main()
        assert json.loads((output/"report.json").read_text())["coarseCache"]["hit"] == bool(index)
        assert json.loads((output/"raw.json").read_text(encoding="utf8")) == raw
        cue, = json.loads((output/"candidates.json").read_text(encoding="utf8"))
        assert cue["scores"] == scores and cue["startUs"] == 100000 and cue["endUs"] == 900000
        assert cue["words"] == [dict(text="海", startUs=150000, endUs=899999, probability=.84)]
    assert infer.call_count == 1
