"""Validate and map aligner output without hiding missing or mismatched lines.

校验强制对齐器的输出，并映射成工程候选行。缺行或文本不一致时直接失败，
不会悄悄丢掉或改写歌词。

Electron 通过 `python-runner.mjs` 启动 `scripts/align_local.py`（整曲对齐）
和 `scripts/refine_line.py`（单句重对齐）。这两个脚本在拿到 stable-ts 的
segments 后调用 `map_aligned_lines`。

给 Go/Node 读者的概念：
- `zip(lines, segments, strict=True)`：并行遍历两个序列；`strict=True`
  要求长度相等，否则抛错（Python 3.10+）。
- `unicodedata.normalize("NFC", text).split()`：先 NFC，再按空白切开并
  重新拼接，相当于去掉所有空白后比较歌词文本。
- 对齐器时间是秒（float）；本模块 `round(t * 1e6)` 转成微秒整数。
"""
import math
import unicodedata

from .errors import EngineError


def _canonical(text):
    """把歌词收成可比较的规范形式：NFC 后去掉所有空白。

    输入：text，原文或对齐器返回的文本。
    输出：无空白的 NFC 字符串。
    失败：无。
    """
    return "".join(unicodedata.normalize("NFC", text).split())


def map_aligned_lines(lines, segments, duration_us):
    """把对齐器的逐句结果映射成未确认的时间轴候选。

    输入：
    - lines：输入歌词行，每项含 `surface`，可选 `id`。
    - segments：对齐器输出，每项含 `text`、秒级 `start`/`end`，可选
      `words`（每词含秒级 `start`/`end`）。
    - duration_us：媒体时长，微秒。
    输出：列表，每项含 `id`、`surface`、`startUs`、`endUs`（微秒）、
    `confirmed: False`、`source: "alignment"`、`issues`。即使时间越界或
    重叠，只要文本对得上仍会返回该行，并把问题写入 `issues`，供人工审阅。
    所有行默认带 `alignment-needs-review`。
    失败：行数不一致抛 `EngineError("ALIGNMENT_INCOMPLETE", ...)`；某行
    文本（去空白后）不一致抛 `EngineError("SOURCE_MISMATCH", ...)`；
    时间戳非有限数抛 `ALIGNMENT_INCOMPLETE`。
    """
    if len(lines) != len(segments):
        raise EngineError("ALIGNMENT_INCOMPLETE", "Aligner did not preserve every input line")
    result = []
    previous_end = 0
    for index, (line, segment) in enumerate(zip(lines, segments, strict=True)):
        if _canonical(line["surface"]) != _canonical(segment["text"]):
            raise EngineError("SOURCE_MISMATCH", f"Aligned text differs at line {index + 1}")
        start, end = segment["start"], segment["end"]
        if not all(isinstance(t, (int, float)) and math.isfinite(t) for t in (start, end)):
            raise EngineError("ALIGNMENT_INCOMPLETE", "Non-finite aligner timestamp")
        start_us, end_us = round(start * 1e6), round(end * 1e6)
        issues = ["alignment-needs-review"]
        if not 0 <= start_us < end_us <= duration_us:
            issues.append("invalid-time-range")
        if start_us < previous_end:
            issues.append("overlapping-time-range")
        words = segment.get("words", [])
        mapped_words = []
        for word in words:
            if not all(isinstance(word.get(key), (int, float)) and math.isfinite(word[key]) for key in ("start", "end")):
                raise EngineError("ALIGNMENT_INCOMPLETE", "Non-finite aligner timestamp")
            mapped_words.append({"text": word.get("word") or word.get("text") or "",
                                 "startUs": round(word["start"] * 1e6), "endUs": round(word["end"] * 1e6)})
        if any(word["endUs"] <= word["startUs"] for word in mapped_words):
            issues.append("zero-duration-token")
        if end_us - start_us > 20_000_000:
            issues.append("long-line-review")
        item = {"id": line.get("id", f"line-{index}"), "surface": line["surface"],
                "startUs": start_us, "endUs": end_us, "confirmed": False,
                "source": "alignment", "issues": issues}
        if mapped_words:
            item["words"] = mapped_words
        result.append(item)
        previous_end = max(previous_end, end_us)
    return result
