from kana_engine.models import (
    DEFAULT_ASR_MODEL, asr_backend, asr_repo, resolve_asr_model,
)


def canonical(model_id):
    return resolve_asr_model(model_id)["id"]


def test_logical_and_legacy_model_ids_resolve_to_the_same_catalog_entry():
    assert canonical("whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert canonical("mlx-community/whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert canonical("mlx-community/whisper-large-v3-mlx") == "whisper-large-v3"
    assert canonical("mobiuslabsgmbh/faster-whisper-large-v3-turbo") == DEFAULT_ASR_MODEL
    assert asr_repo("whisper-large-v3-turbo", "mlx") == "mlx-community/whisper-large-v3-turbo"
    assert asr_repo("whisper-large-v3", "faster-whisper") == "Systran/faster-whisper-large-v3"
    assert asr_repo("whisper-large-v3-turbo", "faster-whisper") == "mobiuslabsgmbh/faster-whisper-large-v3-turbo"


def test_supported_backends_are_apple_silicon_and_windows_x64():
    assert asr_backend("darwin", "arm64") == "mlx"
    assert asr_backend("win32", "AMD64") == "faster-whisper"
