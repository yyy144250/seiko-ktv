# 覆盖：语音识别模型的逻辑 ID、各平台仓库名，以及 Apple Silicon / Windows 后端选择。
# pytest 会自动收集以 test_ 开头的函数。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

from kana_engine.models import (
    DEFAULT_ASR_MODEL, asr_backend, asr_repo, resolve_asr_model,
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
