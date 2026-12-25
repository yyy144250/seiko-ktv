# 覆盖：语音识别模型的逻辑 ID、各平台仓库名，以及 Apple Silicon / Windows 后端选择。
# pytest 会自动收集以 test_ 开头的函数。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

from kana_engine.models import (
    DEFAULT_ASR_MODEL, SEPARATOR_MODEL, asr_backend, asr_model_installed,
    asr_repo, resolve_asr_model, separator_model_installed,
)


def canonical(model_id):
    return resolve_asr_model(model_id)["id"]


# 逻辑 ID 和旧仓库名必须归一到同一条目录项；下载时再按后端换成对应仓库。
def test_logical_and_legacy_model_ids_resolve_to_the_same_catalog_entry():
    assert canonical("whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert canonical("mlx-community/whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert canonical("mlx-community/whisper-large-v3-mlx") == "whisper-large-v3"
    assert canonical("mobiuslabsgmbh/faster-whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert asr_repo("whisper-large-v3-turbo", "mlx") == "mlx-community/whisper-large-v3-turbo"
    assert asr_repo("whisper-large-v3", "faster-whisper") == "Systran/faster-whisper-large-v3"
    assert asr_repo("whisper-large-v3-turbo", "faster-whisper") == "mobiuslabsgmbh/faster-whisper-large-v3-turbo"


# macOS arm64 用 MLX，Windows x64 用 faster-whisper，平台模型 ID 不能串后端。
def test_supported_backends_are_apple_silicon_and_windows_x64():
    assert asr_backend("darwin", "arm64") == "mlx"
    assert asr_backend("win32", "AMD64") == "faster-whisper"


def test_mlx_checks_preferred_weights_and_requires_readable_config(tmp_path):
    (tmp_path / "weights.npz").write_bytes(b"model")
    assert not asr_model_installed(tmp_path, "mlx")
    config = tmp_path / "config.json"
    config.write_bytes(b'{"n_mels":')
    assert not asr_model_installed(tmp_path, "mlx")
    config.write_bytes(b'{"n_mels":128}')
    assert asr_model_installed(tmp_path, "mlx")
    preferred = tmp_path / "weights.safetensors"
    preferred.touch()
    assert not asr_model_installed(tmp_path, "mlx")
    preferred.write_bytes(b"model")
    assert asr_model_installed(tmp_path, "mlx")


def test_faster_whisper_accepts_legacy_layout_and_checks_present_json(tmp_path):
    weights = tmp_path / "model.bin"
    weights.touch()
    (tmp_path / "config.json").write_bytes(b'{"lang_ids":[1]}')
    assert not asr_model_installed(tmp_path, "faster-whisper")
    weights.write_bytes(b"model")
    assert asr_model_installed(tmp_path, "faster-whisper")
    (tmp_path / "vocabulary.json").write_bytes(b'["a","b"]')
    (tmp_path / "preprocessor_config.json").write_bytes(b'{"feature_size":128}')
    tokenizer = tmp_path / "tokenizer.json"
    tokenizer.write_bytes(b'{"model":{"type":"BPE"}}')
    assert asr_model_installed(tmp_path, "faster-whisper")
    tokenizer.write_bytes(b'\xff')
    assert not asr_model_installed(tmp_path, "faster-whisper")


def test_separator_requires_nonempty_weights_and_all_metadata(tmp_path):
    weights = tmp_path / SEPARATOR_MODEL
    weights.touch()
    for name in ("mdx_model_data.json", "vr_model_data.json", "download_checks.json"):
        (tmp_path / name).write_bytes(b'{"model":"data"}')
    assert not separator_model_installed(tmp_path)
    weights.write_bytes(b"model")
    assert separator_model_installed(tmp_path)
    (tmp_path / "vr_model_data.json").write_bytes(b'{"bad":')
    assert not separator_model_installed(tmp_path)
    (tmp_path / "vr_model_data.json").unlink()
    assert not separator_model_installed(tmp_path)
