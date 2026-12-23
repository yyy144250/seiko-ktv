"""Traceable lyric sources. Import candidates never mutate a project.

可追溯的歌词来源。从 UtaTen 拉取的只是未确认候选，不会直接改写工程。

Electron 通过 `python-runner.mjs` 启动 `scripts/lyrics_source.py`（允许
联网）。该脚本调用 `search_url` / `validate_utaten_url` / `fetch_page` /
`parse_search` / `parse_detail`，把结果写到任务目录供 UI 审阅。

给 Go/Node 读者的概念：
- `urllib.parse.urlsplit` / `urljoin` / `urlencode`：拆 URL、解析相对跳转、
  编码查询串，类似 Node 的 `URL` / `querystring`。
- `with requests.get(...) as response:`：with-block 结束时关闭连接。
- `bytearray`：可变字节缓冲，用来累计下载块并检查大小上限。
- 嵌套函数 `flush` / `walk` 使用 `nonlocal`，以便修改外层的 `text`、
  `readings`、`paragraph_break`。
"""
import hashlib
import json
import re
import unicodedata
from urllib.parse import urlencode, urljoin, urlsplit

from .errors import EngineError


PROVIDER_VERSION = "utaten-html-1"
JLYRIC_PROVIDER_VERSION = "jlyric-html-1"
MAX_PAGE_BYTES = 2 * 1024 * 1024
JLYRIC_DETAIL = re.compile(r"^/artist/a[0-9a-f]+/l[0-9a-f]+\.html$")


def validate_utaten_url(url):
    """确认 URL 是允许的 UtaTen HTTPS 歌词页或搜索页。

    输入：url，绝对 URL 字符串。
    输出：原 url。
    失败：非 https、主机不是 `utaten.com`、带 fragment、或路径不是
    `/lyric/<id>/`、`/lyric/search`、`/search` 时抛
    `EngineError("SOURCE_URL_INVALID", ...)`。
    """
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != "utaten.com"
            or parsed.fragment or not (re.fullmatch(r"/lyric/[A-Za-z0-9]+/", parsed.path)
                                      or parsed.path in ("/lyric/search", "/search"))):
        raise EngineError("SOURCE_URL_INVALID", "Expected an HTTPS UtaTen lyric or search URL")
    return url


def validate_jlyric_url(url):
    """确认 URL 是允许的 J-Lyric HTTPS 歌词页或搜索页。"""
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != "j-lyric.net" or parsed.fragment
            or not (JLYRIC_DETAIL.fullmatch(parsed.path) or parsed.path == "/search.php")):
        raise EngineError("SOURCE_URL_INVALID", "Expected an HTTPS J-Lyric lyric or search URL")
    return url


def validate_source_url(url):
    """按主机把 URL 交给 UtaTen 或 J-Lyric 校验。"""
    host = urlsplit(url).netloc
    if host == "j-lyric.net":
        return validate_jlyric_url(url)
    return validate_utaten_url(url)


def jlyric_search_url(title, artist=None):
    """构造 J-Lyric 搜索 URL。ct/ca=2 为中间一致，便于歌名不完全相等时仍能命中。"""
    if not title.strip():
        raise EngineError("INPUT_INVALID", "A title is needed for website search; use audio transcription otherwise")
    params = {"kt": title.strip(), "ct": "2", "ka": (artist or "").strip(), "ca": "2"}
    return "https://j-lyric.net/search.php?" + urlencode(params)


def search_url(title, artist=None):
    """根据歌名（和可选歌手）构造 UtaTen 搜索 URL。

    输入：
    - title：歌名，去掉首尾空白后不能为空。
    - artist：可选歌手名。有歌手时用 title + artist_name 精确字段；
      否则用站点的 layout_search_text / layout_search_type=title。
    输出：`https://utaten.com/search?...` 字符串。
    失败：歌名为空时抛 `EngineError("INPUT_INVALID", ...)`。
    """
    if not title.strip():
        raise EngineError("INPUT_INVALID", "A title is needed for website search; use audio transcription otherwise")
    if artist:
        params = {"title": title.strip(), "artist_name": artist.strip()}
    else:
        params = {"layout_search_text": title.strip(), "layout_search_type": "title"}
    return "https://utaten.com/search?" + urlencode(params)


def fetch_page(url):
    """Bounded public-page request; validate each redirect before following it.

    有界地请求公开页面；每次重定向前先校验目标 URL。

    输入：url，须先能通过 `validate_utaten_url`，或为允许的搜索跳转。
    输出：二元组 `(html_text, final_url)`。HTML 按 utf-8-sig 解码。
    失败：URL 非法、超过 4 次跳转、非 HTML、超过 2 MiB、空响应、网络错误
    时抛对应的 `EngineError`。连接超时 5 秒，读取超时 20 秒。
    """
    import requests
    validate_source_url(url)
    current = url
    try:
        for _ in range(4):
            with requests.get(current, timeout=(5, 20), allow_redirects=False, stream=True,
                              headers={"User-Agent": "KanaStudio/0.0.1 (local lyric import)"}) as response:
                if 300 <= response.status_code < 400:
                    target = urljoin(current, response.headers.get("Location", ""))
                    # UtaTen also redirects search to its public /search/=/... URL.
                    # 搜索可能跳到 /search/=/...，该路径不在 validate 白名单里，
                    # 但仍限制在 utaten.com 且无 fragment。
                    parsed = urlsplit(target)
                    if (parsed.scheme == "https" and parsed.netloc == "utaten.com"
                            and parsed.path.startswith("/search/=/") and not parsed.fragment):
                        current = target
                    elif parsed.scheme == "https" and parsed.netloc == "j-lyric.net" and parsed.path == "/search.php" and not parsed.fragment:
                        current = target
                    else:
                        current = validate_source_url(target)
                    continue
                response.raise_for_status()
                if "text/html" not in response.headers.get("Content-Type", ""):
                    raise EngineError("SOURCE_LAYOUT_CHANGED", "Source did not return HTML")
                body = bytearray()
                for chunk in response.iter_content(65536):
                    body.extend(chunk)
                    if len(body) > MAX_PAGE_BYTES:
                        raise EngineError("SOURCE_TOO_LARGE", "Lyric source exceeded size limit")
                if not body.strip():
                    raise EngineError("SOURCE_EMPTY_RESPONSE", "Website returned an empty response, not a verified no-match result")
                return bytes(body).decode("utf-8-sig"), current
    except requests.RequestException as exc:
        raise EngineError("SOURCE_NETWORK_FAILED", f"Lyric request failed: {type(exc).__name__}") from exc
    raise EngineError("SOURCE_REDIRECT_LIMIT", "Too many lyric source redirects")


def _soup(html):
    """把 HTML 解析成 BeautifulSoup 文档。

    输入：html，非空字符串。
    输出：BeautifulSoup 对象。
    失败：空白 HTML 抛 `EngineError("SOURCE_EMPTY_RESPONSE", ...)`。
    """
    from bs4 import BeautifulSoup
    if not html.strip():
        raise EngineError("SOURCE_EMPTY_RESPONSE", "Empty HTML is not a no-match result")
    return BeautifulSoup(html, "html.parser")


def parse_search(html):
    """Only scoped search rows count, never recommendations elsewhere on page.

    只统计搜索结果区域内的行，忽略页面其它位置的推荐。

    输入：html，搜索页 HTML。
    输出：候选列表，每项含 `title`、`artist`、`url`、`confirmed: False`。
    明确的「找不到歌词」页面返回空列表。
    失败：找不到结果容器，或既无合法行也无明确无结果标记时抛
    `EngineError("SOURCE_LAYOUT_CHANGED", ...)`。
    """
    soup = _soup(html)
    # Verified in the live browser: no-match pages still contain new-song links.
    # 无结果页仍可能带新歌链接，因此必须先看「検索結果」标题后的提示文案。
    heading = soup.find(["h2", "h3"], string=lambda s: s and s.strip() == "検索結果")
    if heading:
        following = heading.find_next_sibling()
        if following and "ごめんなさい。歌詞が見つかりませんでした。" in following.get_text():
            return []
    result_root = soup.select_one(".searchResult, .searchResultList")
    if result_root is None:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "Recognized search results container missing")
    found = {}
    for row in result_root.select("tr, li"):
        link = row.select_one('a[href^="/lyric/"]')
        if link is None or not re.fullmatch(r"/lyric/[A-Za-z0-9]+/", link.get("href", "")):
            continue
        url = validate_utaten_url(urljoin("https://utaten.com", link["href"]))
        artist = row.select_one('a[href^="/artist/"]')
        title = link.get_text(" ", strip=True)
        if title:
            found[url] = {"title": title, "artist": artist.get_text(" ", strip=True) if artist else None,
                          "url": url, "confirmed": False}
    if not found and not result_root.select_one(".noResult, .noResults"):
        raise EngineError("SOURCE_LAYOUT_CHANGED", "No recognized rows or explicit no-result marker")
    return list(found.values())


def parse_detail(html, url):
    """Read visible lyric DOM and ruby spans; ignore romanization and JSON-LD lyrics.

    读取可见歌词 DOM 和 ruby 标注；忽略罗马字和 JSON-LD 里的歌词正文。

    输入：
    - html：歌词详情页 HTML。
    - url：请求时的详情 URL，须通过校验，且若页面有 canonical 则必须一致。
    输出：字典，含 source / providerVersion / url / title / artist /
    htmlSha256 / confirmed: False / lines。每行含 surface、
    paragraphBreakBefore，以及 readings（start/end 为去掉行首空白后的
    码点下标）。
    失败：URL 非法、找不到唯一的 `.lyricBody .hiragana`、缺歌曲元数据、
    canonical 不一致、ruby 结构损坏、或没有任何歌词行时抛 `EngineError`。
    """
    from bs4 import NavigableString, Comment
    validate_utaten_url(url)
    soup = _soup(html)
    containers = soup.select(".lyricBody .hiragana")
    if len(containers) != 1:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "Expected exactly one hiragana lyric container")
    metadata = None
    for node in soup.select('script[type="application/ld+json"]'):
        try:
            data = json.loads(node.string or node.get_text())
        except (ValueError, TypeError):
            continue
        values = data if isinstance(data, list) else [data]
        metadata = next((v for v in values if isinstance(v, dict) and v.get("@type") == "MusicComposition"), metadata)
    if not metadata or not metadata.get("name"):
        raise EngineError("SOURCE_LAYOUT_CHANGED", "Song metadata missing")
    canonical = soup.select_one('link[rel="canonical"]')
    if canonical and canonical.get("href") != url:
        raise EngineError("SOURCE_MISMATCH", "Canonical song URL differs from requested detail")

    lines, text, readings = [], "", []
    paragraph_break = False

    def flush():
        """把当前累积文本收成一行；空行则记为下一段的段落分隔。"""
        nonlocal text, readings, paragraph_break
        leading = len(text) - len(text.lstrip())
        surface = text.strip()
        if surface:
            lines.append({"id": f"lyric-{len(lines)}", "surface": surface,
                          "paragraphBreakBefore": paragraph_break,
                          "readings": [{**r, "start": r["start"]-leading, "end": r["end"]-leading} for r in readings]})
            paragraph_break = False
        else:
            paragraph_break = bool(lines)
        text, readings = "", []

    def walk(node):
        """深度优先遍历歌词 DOM，收集正文和 ruby。"""
        nonlocal text
        if isinstance(node, Comment):
            return
        if isinstance(node, NavigableString):
            # HTML source indentation is not a lyric line break; <br> is.
            # HTML 源码里的缩进换行不是歌词换行；只有 <br> 才断行。
            value = str(node)
            text += unicodedata.normalize("NFC", re.sub(r"[\t\r\n]+", "", value))
            return
        if node.name == "br":
            flush()
        elif node.name in ("script", "style", "rt", "rp") or "rt" in node.get("class", []):
            return
        elif node.name == "ruby" or "ruby" in node.get("class", []):
            rb, rt = node.select_one("rb, .rb"), node.select_one("rt, .rt")
            if rb is None or rt is None:
                raise EngineError("SOURCE_LAYOUT_CHANGED", "Ruby base/reading pair missing")
            base = unicodedata.normalize("NFC", rb.get_text())
            reading = unicodedata.normalize("NFC", rt.get_text().strip())
            if not base or not reading or "\n" in base:
                raise EngineError("SOURCE_LAYOUT_CHANGED", "Invalid ruby text")
            readings.append({"start": len(text), "end": len(text)+len(base), "reading": reading,
                             "confirmed": False, "locked": False})
            text += base
        else:
            for child in node.children:
                walk(child)
    walk(containers[0])
    flush()
    if not lines:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "No lyric lines found")
    return {"source": "utaten", "providerVersion": PROVIDER_VERSION, "url": url,
            "title": metadata["name"],
            "artist": metadata.get("recordedAs", {}).get("byArtist", {}).get("name"),
            "htmlSha256": hashlib.sha256(html.encode()).hexdigest(),
            "confirmed": False, "lines": lines}


def parse_jlyric_search(html):
    """解析 J-Lyric 搜索结果。明确的「見つかりませんでした。」返回空列表。"""
    soup = _soup(html)
    missing = soup.select_one("div.bdyc")
    if missing and "見つかりませんでした。" in missing.get_text():
        return []
    found = {}
    for block in soup.select("div.bdy"):
        link = block.select_one('p.mid a[href*="/artist/"]')
        if link is None:
            continue
        href = link.get("href", "")
        if not JLYRIC_DETAIL.fullmatch(href):
            continue
        url = validate_jlyric_url(urljoin("https://j-lyric.net", href))
        artist = block.select_one('p.sml a[href^="/artist/"]')
        title = link.get_text(" ", strip=True)
        if title:
            found[url] = {"title": title, "artist": artist.get_text(" ", strip=True) if artist else None,
                          "url": url, "confirmed": False}
    if not found:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "No recognized J-Lyric rows or explicit no-result marker")
    return list(found.values())


def parse_jlyric_detail(html, url):
    """读取 J-Lyric `#Lyric` 正文。该站通常没有逐字注音，readings 为空。"""
    from bs4 import NavigableString, Comment
    validate_jlyric_url(url)
    soup = _soup(html)
    container = soup.select_one("p#Lyric")
    if container is None:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "Expected exactly one J-Lyric lyric container")
    heading = soup.select_one("div.cap h2")
    heading_text = heading.get_text(" ", strip=True) if heading else ""
    title = heading_text[1:heading_text.index("」")] if heading_text.startswith("「") and "」" in heading_text else heading_text or None
    artist_link = soup.select_one('div.lbdy p.sml a[href^="/artist/"]')
    artist = artist_link.get_text(" ", strip=True) if artist_link else None
    if not title:
        page_title = soup.title.get_text(" ", strip=True) if soup.title else ""
        title = page_title.split("／")[0] if page_title else None
    if not title:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "Song metadata missing")

    lines, text, paragraph_break = [], "", False

    def flush():
        nonlocal text, paragraph_break
        surface = unicodedata.normalize("NFC", text).strip()
        if surface:
            lines.append({"id": f"lyric-{len(lines)}", "surface": surface,
                          "paragraphBreakBefore": paragraph_break, "readings": []})
            paragraph_break = False
        else:
            paragraph_break = bool(lines)
        text = ""

    def walk(node):
        nonlocal text
        if isinstance(node, Comment):
            return
        if isinstance(node, NavigableString):
            text += unicodedata.normalize("NFC", re.sub(r"[\t\r\n]+", "", str(node)))
            return
        if node.name == "br":
            flush()
        elif node.name in ("script", "style"):
            return
        else:
            for child in node.children:
                walk(child)

    walk(container)
    flush()
    if not lines:
        raise EngineError("SOURCE_LAYOUT_CHANGED", "No lyric lines found")
    return {"source": "jlyric", "providerVersion": JLYRIC_PROVIDER_VERSION, "url": url,
            "title": title, "artist": artist,
            "htmlSha256": hashlib.sha256(html.encode()).hexdigest(),
            "confirmed": False, "lines": lines}
