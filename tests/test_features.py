# 覆盖：对齐词时间保留、词级 karaoke 窗口、J-Lyric 解析、罗马字。
import json

from kana_engine.alignment import map_aligned_lines
from kana_engine.layout import fill_windows_from_words
from kana_engine.lyrics import parse_jlyric_detail, parse_jlyric_search, validate_jlyric_url
from kana_engine.romaji import kana_to_romaji, line_romaji
from kana_engine.errors import EngineError
import pytest


def test_alignment_keeps_word_timestamps():
    lines = [{"id": "a", "surface": "今日は晴れ"}]
    segments = [{"text": "今日は晴れ", "start": 1, "end": 3, "words": [
        {"word": "今日", "start": 1.0, "end": 1.4},
        {"word": "は", "start": 1.4, "end": 1.6},
        {"word": "晴れ", "start": 1.6, "end": 3.0},
    ]}]
    result = map_aligned_lines(lines, segments, 10_000_000)
    assert result[0]["words"][0]["text"] == "今日"
    assert result[0]["words"][2]["endUs"] == 3_000_000


def test_word_fill_windows_require_matching_text():
    words = [{"text": "今日", "startUs": 1_000_000, "endUs": 1_400_000},
             {"text": "は", "startUs": 1_400_000, "endUs": 1_600_000}]
    windows = fill_windows_from_words(100, 160, ["今日", "は"], words)
    assert windows[0][0] == 100
    assert fill_windows_from_words(100, 160, ["今日", "は"], [{"text": "明日", "startUs": 1_000_000, "endUs": 1_200_000}]) is None


def test_jlyric_search_and_detail_keep_repeated_lines():
    search = '''<div class="bdy"><p class="mid"><a href="/artist/a061652/l050f8a.html">試験曲</a></p>
    <p class="sml">歌：<a href="/artist/a061652/">歌手</a></p></div>'''
    rows = parse_jlyric_search(search)
    assert rows[0]["url"] == "https://j-lyric.net/artist/a061652/l050f8a.html"
    assert parse_jlyric_search('<div class="bdyc">見つかりませんでした。</div>') == []
    html = '''<div class="cap"><h2>「試験曲」歌詞</h2></div><div class="lbdy">
    <p class="sml">歌：<a href="/artist/a061652/">歌手</a></p>
    <p id="Lyric">今日は晴れ<br><br>今日は晴れ<br></p></div>'''
    detail = parse_jlyric_detail(html, "https://j-lyric.net/artist/a061652/l050f8a.html")
    assert [line["surface"] for line in detail["lines"]] == ["今日は晴れ", "今日は晴れ"]
    assert detail["lines"][1]["paragraphBreakBefore"]
    with pytest.raises(EngineError):
        validate_jlyric_url("https://evil.test/artist/a061652/l050f8a.html")


def test_romaji_from_readings():
    assert kana_to_romaji("がっこう") == "gakkou"
    assert line_romaji({"surface": "学校", "readings": [{"start": 0, "end": 2, "reading": "がっこう"}]}) == "gakkou"
