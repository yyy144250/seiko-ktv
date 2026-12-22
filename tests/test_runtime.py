from kana_engine.runtime import executable_name, libass_filenames


def test_windows_runtime_uses_exe_and_dll_names(monkeypatch):
    monkeypatch.setattr("kana_engine.runtime.sys.platform", "win32")
    assert executable_name("ffmpeg") == "ffmpeg.exe"
    assert "libass.dll" in libass_filenames()


def test_macos_runtime_keeps_unix_binary_names(monkeypatch):
    monkeypatch.setattr("kana_engine.runtime.sys.platform", "darwin")
    assert executable_name("ffmpeg") == "ffmpeg"
    assert libass_filenames() == ("libass.9.dylib",)
