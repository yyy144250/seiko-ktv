# 覆盖：Python 引擎在 Windows / macOS 上查找本地可执行文件和 libass 库时的文件名。
# pytest 会自动收集以 test_ 开头的函数。monkeypatch 用来临时改掉当前平台。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

from kana_engine.runtime import executable_name, libass_filenames


# Windows 上 ffmpeg 要带 .exe，libass 用 .dll。
def test_windows_runtime_uses_exe_and_dll_names(monkeypatch):
    monkeypatch.setattr("kana_engine.runtime.sys.platform", "win32")
    assert executable_name("ffmpeg") == "ffmpeg.exe"
    assert "libass.dll" in libass_filenames()


# macOS 保持 Unix 风格文件名，libass 是带版本号的 .dylib。
def test_macos_runtime_keeps_unix_binary_names(monkeypatch):
    monkeypatch.setattr("kana_engine.runtime.sys.platform", "darwin")
    assert executable_name("ffmpeg") == "ffmpeg"
    assert libass_filenames() == ("libass.9.dylib",)
