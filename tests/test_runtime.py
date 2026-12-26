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


def test_source_tools_resolve_without_shell_path(tmp_path, monkeypatch):
    from kana_engine import runtime

    monkeypatch.setattr(runtime, "resource_root", lambda: tmp_path)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.delenv("KANA_FFMPEG", raising=False)
    monkeypatch.delenv("KANA_FFPROBE", raising=False)

    def tool(directory, name):
        file = tmp_path / ".local" / directory / executable_name(name)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"fixture")
        file.chmod(0o755)
        return str(file.resolve())

    probe = tool("bin", "ffprobe")
    ffmpeg = tool("native", "ffmpeg")
    assert runtime.executable("ffmpeg") == ffmpeg
    assert runtime.executable("ffprobe") == probe
    preferred = tool("native", "ffprobe")
    assert runtime.executable("ffprobe") == preferred
    monkeypatch.setenv("KANA_FFPROBE", probe)
    assert runtime.executable("ffprobe") == probe


def test_frozen_runtime_does_not_search_development_bin(tmp_path, monkeypatch):
    import pytest
    from kana_engine import runtime

    monkeypatch.setattr(runtime, "resource_root", lambda: tmp_path)
    monkeypatch.setattr(runtime.sys, "frozen", True, raising=False)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.delenv("KANA_FFPROBE", raising=False)
    file = tmp_path / ".local/bin" / executable_name("ffprobe")
    file.parent.mkdir(parents=True)
    file.touch(mode=0o755)
    with pytest.raises(runtime.EngineError, match="Missing ffprobe"):
        runtime.executable("ffprobe")
