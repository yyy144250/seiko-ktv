# 覆盖：从歌词站点解析详情和搜索结果时的注音偏移、重复句、URL 范围，以及页面结构变化时的失败。
# pytest 会自动收集以 test_ 开头的函数。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

import json

import pytest

from kana_engine.errors import EngineError
from kana_engine.lyrics import parse_detail, parse_search, validate_utaten_url


URL = "https://utaten.com/lyric/test123/"


# 详情页要保留注音码点偏移和重复句；侧栏推荐和罗马音不能混进正文。
def test_ruby_offsets_repeats_and_excluded_recommendations():
    # Entirely self-authored text; no third-party lyrics in fixtures.
    metadata = json.dumps({"@type": "MusicComposition", "name": "試験曲", "recordedAs": {"byArtist": {"name": "Test"}}})
    line = '<span class="ruby"><span class="rb">今日</span><span class="rt">きょう</span></span>は晴れ'
    html = f'<script type="application/ld+json">{metadata}</script><div class="lyricBody"><div class="hiragana">\n {line}<br><br>{line}</div><div class="romaji">WRONG</div></div><aside>WRONG</aside>'
    data = parse_detail(html, URL)
    assert [l["surface"] for l in data["lines"]] == ["今日は晴れ", "今日は晴れ"]
    assert data["lines"][1]["paragraphBreakBefore"]
    assert data["lines"][0]["readings"][0] == {"start": 0, "end": 2, "reading": "きょう", "confirmed": False, "locked": False}


# 只允许 https 的官方歌词站点；明文、仿冒域名、带用户信息、非默认端口和 IP 都要拒绝。
@pytest.mark.parametrize("url", ["http://utaten.com/lyric/x/", "https://utaten.com.evil.test/lyric/x/", "https://user@utaten.com/lyric/x/", "https://utaten.com:8443/lyric/x/", "https://127.0.0.1/lyric/x/"])
def test_source_url_scope(url):
    with pytest.raises(EngineError):
        validate_utaten_url(url)


# 空页面或站点改版不能被当成“没有搜索结果”；只有明确的无结果文案才返回空列表。
def test_empty_or_changed_search_never_becomes_no_match():
    for html in ["", '<aside><a href="/lyric/x/">Recommendation</a></aside>', '<div class="searchResult"><p>Unknown layout</p></div>']:
        with pytest.raises(EngineError):
            parse_search(html)
    assert parse_search('<div class="searchResult"><p class="noResult">No results</p></div>') == []
    assert parse_search('<h2>検索結果</h2><div>ごめんなさい。歌詞が見つかりませんでした。</div><table><tr><td><a href="/lyric/x/">New release</a></td></tr></table>') == []


# 搜索结果只保留歌名、作者和链接，不能把歌词摘录当成标题。
def test_search_rows_keep_title_artist_pair_not_lyric_excerpt():
    html = '<table class="searchResult artistLyricList"><tr><td><p class="searchResult__title"><a href="/lyric/test123/">試験曲</a></p></td><td><a href="/artist/1/">作者</a></td><td><a href="/lyric/test123/">今日は晴れ</a></td></tr></table>'
    assert parse_search(html) == [{"title": "試験曲", "artist": "作者", "url": URL, "confirmed": False}]


# 注音标签不完整时必须失败，不能把缺读音的汉字悄悄摊平成普通文本。
def test_incomplete_ruby_is_not_silently_flattened():
    metadata = '{"@type":"MusicComposition","name":"Test"}'
    html = f'<script type="application/ld+json">{metadata}</script><div class="lyricBody"><div class="hiragana"><span class="ruby"><span class="rb">今日</span></span></div></div>'
    with pytest.raises(EngineError):
        parse_detail(html, URL)
