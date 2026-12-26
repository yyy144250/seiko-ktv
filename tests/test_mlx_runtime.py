from types import SimpleNamespace
from unittest.mock import Mock
import subprocess

import pytest

from kana_engine import mlx_runtime as runtime


def test_os_target_guards_both_mlx_distributions(monkeypatch):
    from pathlib import Path
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]/"scripts"))
    from build_engine import check_mlx_target
    wheel15 = "Tag: cp312-cp312-macosx_15_0_arm64\n"
    wheel26 = "Tag: py3-none-macosx_26_0_arm64\n"
    assert runtime.compatible_wheel(wheel15, 15)
    assert runtime.compatible_wheel(wheel15, 26)
    assert not runtime.compatible_wheel(wheel26, 15)
    check_mlx_target(lambda _: wheel15)
    for broken in ("mlx", "mlx-metal"):
        with pytest.raises(RuntimeError, match="macOS 15"):
            check_mlx_target(lambda name: wheel26 if name == broken else wheel15)


@pytest.mark.parametrize("rc,expected", [(0, "gpu"), (-5, "cpu"), (1, "cpu"), ("timeout", "cpu")])
def test_compute_probe_is_isolated_and_cached(monkeypatch, rc, expected):
    monkeypatch.delenv("SEIKO_MLX_DEVICE", raising=False)
    monkeypatch.setattr(runtime.sys, "platform", "darwin")
    monkeypatch.setattr(runtime.platform, "mac_ver", lambda: ("15.6.1",))
    monkeypatch.setattr(runtime, "distribution", lambda _: SimpleNamespace(read_text=lambda _: ""))
    run = Mock(return_value=SimpleNamespace(returncode=rc))
    if rc == "timeout":
        run.side_effect = subprocess.TimeoutExpired("probe", 30)
    monkeypatch.setattr(runtime.subprocess, "run", run)
    runtime.mlx_device.cache_clear()
    try:
        for _ in range(2):
            assert runtime.mlx_device()["device"] == expected
        assert run.call_count == 1
        runtime.mlx_device.cache_clear()
        monkeypatch.setenv("SEIKO_MLX_DEVICE", "cpu")
        assert runtime.mlx_device()["device"] == "cpu"
        assert run.call_count == 1
    finally:
        runtime.mlx_device.cache_clear()


def test_cpu_path_does_not_require_mlx(monkeypatch, tmp_path):
    from kana_engine import asr, whisper_cpu
    monkeypatch.setattr(asr, "asr_backend", lambda: "mlx")
    monkeypatch.setattr(asr, "mlx_device", lambda: {"device": "cpu", "fallback": "Metal unavailable"})
    model = Mock()
    model.transcribe.return_value = {"segments": []}
    monkeypatch.setattr(whisper_cpu, "load_cpu", lambda path: model)
    result, options = asr.transcribe_pcm(b"fixture", tmp_path)
    assert not options["fp16"] and result == {"segments": []}
    assert asr.alignment_provider() == "stable-ts-whisper-cpu"
