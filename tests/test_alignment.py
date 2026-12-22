# 覆盖：把对齐器输出映射回歌词行时的身份保留、零时长可见、文本被改写，以及重叠时间不被静默修复。
# pytest 会自动收集以 test_ 开头的函数。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

import pytest

from kana_engine.alignment import map_aligned_lines
from kana_engine.errors import EngineError


# 重复歌词仍按原来的行 ID 对齐；零时长要对用户可见，且结果默认未确认。
def test_repeated_lines_keep_identity_and_zero_duration_is_visible():
    lines = [{"id": "a", "surface": "今日は晴れ"}, {"id": "b", "surface": "今日は晴れ"}]
    segments = [{"text": "今日は晴れ", "start": 1, "end": 2},
                {"text": "今日は晴れ", "start": 5, "end": 5, "words": [{"start": 5, "end": 5}]}]
    result = map_aligned_lines(lines, segments, 10_000_000)
    assert [r["id"] for r in result] == ["a", "b"]
    assert "zero-duration-token" in result[1]["issues"]
    assert "invalid-time-range" in result[1]["issues"]
    assert all(not r["confirmed"] for r in result)


# 对齐器丢掉歌词或改写文本时必须失败，不能拿错误文本继续往下走。
def test_aligner_dropped_or_changed_text_is_rejected():
    lines = [{"id": "a", "surface": "今日は晴れ"}]
    for segments in ([], [{"text": "明日は雨", "start": 0, "end": 1}]):
        with pytest.raises(EngineError):
            map_aligned_lines(lines, segments, 10_000_000)


# 相邻行时间重叠时保留原始时间，只打上问题标记，不自动挪动。
def test_overlap_not_silently_repaired():
    lines = [{"id": "a", "surface": "晴れ"}, {"id": "b", "surface": "雨"}]
    result = map_aligned_lines(lines, [{"text": "晴れ", "start": 1, "end": 3}, {"text": "雨", "start": 2, "end": 4}], 10_000_000)
    assert result[1]["startUs"] == 2_000_000
    assert "overlapping-time-range" in result[1]["issues"]
