"""Fetch a source candidate or record why online lookup needs a fallback.

命令：`python scripts/lyrics_source.py --title <歌名> [--artist 歌手] --output <dir>`
      `python scripts/lyrics_source.py --url <详情页> --output <dir>`
打包后：`seiko-worker lyrics_source.py ...`

调用方：Electron 在线查找歌词（`main.mjs`）。`--title` 与 `--url` 互斥且必选其一。
开发者也可以单独抓取候选，供后续人工选择。

输入：搜索用的标题（可选歌手），或已知详情页 URL；输出目录必须尚不存在。
输出：尽量保存 `source.html`；始终写 `result.json`。
stdout 打印不含完整 candidate/candidates 的摘要 JSON。
状态可能是 `candidate`、`needs-selection`、`no-match` 或 `source-unavailable`。
本脚本不会自动选定某一条搜索结果（`selectedAutomatically` 固定为 False）。

网络：需要。通过 `kana_engine.lyrics.fetch_page` 访问歌词来源站点。
失败时不抛给调用方未处理异常，而是把原因记进 result，方便 UI 回退到粘贴歌词。

Python 语法（本文件首次说明）：
- `add_mutually_exclusive_group(required=True)`：一组参数里必须且只能出现一个。
- `try/except EngineError`：只捕获引擎定义的来源错误，其它异常仍向上抛。
- dict 推导 `{k: v for k, v in result.items() if ...}`：过滤掉体积大的字段再打印。
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from kana_engine.errors import EngineError
from kana_engine.lyrics import (fetch_page, jlyric_search_url, parse_detail, parse_jlyric_detail,
                               parse_jlyric_search, parse_search, search_url, validate_source_url)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--title")
    group.add_argument("--url")
    parser.add_argument("--artist")
    parser.add_argument("--source", choices=("utaten", "jlyric"), default="utaten")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    if args.url:
        url = validate_source_url(args.url)
        source = "jlyric" if "j-lyric.net" in url else "utaten"
    else:
        source = args.source
        url = jlyric_search_url(args.title, args.artist) if source == "jlyric" else search_url(args.title, args.artist)
    result = {"requestedUrl": url, "fetchedAt": datetime.now(timezone.utc).isoformat(),
              "selectedAutomatically": False, "provider": source}
    try:
        html, final_url = fetch_page(url)
        (args.output/"source.html").write_text(html, encoding="utf-8")
        if args.url:
            candidate = parse_jlyric_detail(html, final_url) if source == "jlyric" else parse_detail(html, final_url)
            result.update(status="candidate", candidate=candidate)
        else:
            candidates = parse_jlyric_search(html) if source == "jlyric" else parse_search(html)
            result.update(status="needs-selection" if candidates else "no-match", candidates=candidates)
    except EngineError as exc:
        result.update(status="source-unavailable", error={"code": exc.code, "message": str(exc)})
    (args.output/"result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in result.items() if k not in ("candidate", "candidates")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
