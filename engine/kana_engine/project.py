"""工程 JSON 的校验、资源解析和文件摘要。

Electron 不直接调用本模块。`scripts/export_review.py` 在导出前调用
`validate` / `digest`；`scripts/inspect_media.py`、
`scripts/import_audio_lyrics.py`、`scripts/import_screen_lyrics.py`、
`scripts/transcribe_local.py`、`scripts/align_local.py` 用 `digest`
记录素材哈希。`kana_engine.media` 导出时用 `resolve_asset` 打开素材；
`kana_engine.layout` 排版前用 `validate(..., for_export=True)`。

给 Go/Node 读者的概念：
- `unicodedata.normalize("NFC", text)`：把文本收成 Unicode NFC，避免
  组合字符（例如浊点）导致同一字形有两种码点序列。
- `regex.finditer(r"\\X", text)`：`\\X` 匹配一个 grapheme cluster（字素簇），
  例如「が」即使由两个码点组成也算一个显示单元。读音区间必须落在字素边界上。
- `lambda r: r["start"]`：匿名函数，类似 JS 箭头函数 `r => r.start`。
- `Path.is_relative_to(root)`：判断解析后的路径是否仍在工程目录内，用来
  阻止 `../` 逃逸。
"""

import hashlib
import json
import unicodedata
from pathlib import Path

import regex
from jsonschema import Draft202012Validator, FormatChecker

from .errors import EngineError
from .runtime import resource_root


def digest(path, on_progress=None):
    """计算文件的 SHA-256 十六进制摘要。

    输入：
    - path：文件路径。
    - on_progress：可选回调，参数为 0~1 的已读比例。空文件结束时也会报到 1。
    输出：64 位小写 hex 字符串。
    失败：文件不存在或无法读取时由 pathlib / OS 抛出。
    """
    path = Path(path)
    size = path.stat().st_size
    done = 0
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
            done += len(chunk)
            if on_progress:
                on_progress(1 if size <= 0 else min(1, done / size))
    if on_progress and size <= 0:
        on_progress(1)
    return h.hexdigest()


def validate(project, *, for_export=False):
    """按 JSON Schema 和领域规则校验工程对象。

    输入：
    - project：已解析的工程 dict。
    - for_export：为 `True` 时额外要求媒体、字体、歌词、导出音轨齐全，
      每行都有 Cue，且 Cue 在 ASS 厘秒量化后互不重叠。
    输出：原 project 对象（校验通过时原样返回）。
    失败：Schema 或领域规则不满足时抛 `EngineError("INPUT_INVALID", ...)`；
    导出缺项抛 `EngineError("INPUT_INCOMPLETE", ...)`。
    时间字段 `startUs` / `endUs` / `durationUs` 均为微秒。
    """
    schema = json.loads((resource_root() / "docs/contracts/project.schema.json").read_text(encoding="utf-8"))
    errors = list(Draft202012Validator(schema, format_checker=FormatChecker()).iter_errors(project))
    if errors:
        raise EngineError("INPUT_INVALID", errors[0].message)
    assets = {a["id"]: a for a in project["assets"]}
    lines = {line["id"]: line for line in project["lines"]}
    ids = [a["id"] for a in project["assets"]] + [l["id"] for l in project["lines"]]
    ids += [r["id"] for l in project["lines"] for r in l["readings"]]
    ids += [c["id"] for c in project["cues"]]
    if len(ids) != len(set(ids)):
        raise EngineError("INPUT_INVALID", "Duplicate entity ID")
    if len({l["order"] for l in lines.values()}) != len(lines):
        raise EngineError("INPUT_INVALID", "Duplicate lyric order")
    for line in lines.values():
        text = line["surface"]
        if unicodedata.normalize("NFC", text) != text:
            raise EngineError("INPUT_INVALID", "Lyric text must be NFC normalized")
        # 合法切分点：字符串开头，以及每个 grapheme 的结束下标。
        boundaries = {0, *(m.end() for m in regex.finditer(r"\X", text))}
        end = 0
        for reading in sorted(line["readings"], key=lambda r: r["start"]):
            a, b = reading["start"], reading["end"]
            if not (end <= a < b <= len(text) and a in boundaries and b in boundaries):
                raise EngineError("INPUT_INVALID", "Overlapping, invalid or split-grapheme reading range")
            if "\n" in text[a:b] or not regex.fullmatch(r"[\p{Hiragana}\u3099\u309Aー ・]+", reading["reading"]):
                raise EngineError("INPUT_INVALID", "Reading must be hiragana and cannot cross a line break")
            end = b
    seen = set()
    duration = project["media"]["durationUs"] if project["media"] else 0
    for cue in project["cues"]:
        if cue["lineId"] not in lines or cue["lineId"] in seen:
            raise EngineError("INPUT_INVALID", "Missing or duplicate Cue line reference")
        if not (0 <= cue["startUs"] < cue["endUs"] <= duration):
            raise EngineError("INPUT_INVALID", "Cue outside project timeline")
        seen.add(cue["lineId"])
    refs = []
    if project["media"]:
        refs.append((project["media"]["videoAssetId"], {"source-video"}))
    if project["style"]:
        refs.append((project["style"]["fontAssetId"], {"font"}))
        s = project["style"]
        if 2 * s["safeMarginXPx"] >= s["canvasWidth"] or 2 * s["safeMarginYPx"] >= s["canvasHeight"]:
            raise EngineError("INPUT_INVALID", "Subtitle margins leave no usable canvas")
    if project["exportPreferences"]["audioAssetId"]:
        refs.append((project["exportPreferences"]["audioAssetId"], {"source-video", "source-audio", "instrumental", "vocals"}))
    for identity, roles in refs:
        if identity not in assets or assets[identity]["role"] not in roles:
            raise EngineError("INPUT_INVALID", f"Invalid asset reference: {identity}")
    for source in [l["source"] for l in lines.values()] + [r["source"] for l in lines.values() for r in l["readings"]] + [c["source"] for c in project["cues"]]:
        if source["assetId"] and source["assetId"] not in assets:
            raise EngineError("INPUT_INVALID", "Missing source asset")
    if for_export:
        if not project["media"] or not project["style"] or not lines or not project["exportPreferences"]["audioAssetId"]:
            raise EngineError("INPUT_INCOMPLETE", "Media, font, lyrics and selected audio are required")
        if set(lines) != seen:
            raise EngineError("INPUT_INCOMPLETE", "Every lyric line needs a Cue")
        last = 0
        for cue in sorted(project["cues"], key=lambda c: c["startUs"]):
            # Check the same centisecond quantization used by ASS export.
            # ASS 时间精度是厘秒（10 ms）。这里用与导出相同的四舍五入，
            # 避免微秒不重叠、量化后却重叠。
            start, end = quantized_range(cue)
            if start < last:
                raise EngineError("INPUT_INVALID", "Cues overlap after ASS time quantization")
            last = end
    return project


def quantized_range(cue):
    """把 Cue 的微秒区间四舍五入到 ASS 厘秒，并保证至少 1 厘秒。

    输入：cue，含整数 `startUs` / `endUs`（微秒）。
    输出：`(start_cs, end_cs)`，单位为厘秒（1 cs = 10_000 µs）。
    换算：`(us + 5000) // 10000` 即四舍五入到最近厘秒；若结束不大于开始，
    则把结束抬到 `start + 1`。
    失败：本函数不校验字段类型；调用方需保证 cue 已通过 Schema。
    """
    start = (cue["startUs"] + 5000) // 10000
    return start, max(start + 1, (cue["endUs"] + 5000) // 10000)


def resolve_asset(project_path, asset):
    """解析工程素材的真实路径，并核对大小与 SHA-256。

    输入：
    - project_path：工程 JSON 路径；相对素材相对于其所在目录。
    - asset：工程 `assets` 中的一项，含 `location`、`byteSize`、`sha256`。
    输出：解析后的绝对 `pathlib.Path`。
    失败：相对路径逃出工程目录抛 `PATH_INVALID`；文件缺失、大小或哈希
    变化抛 `ASSET_CHANGED`。
    """
    root = Path(project_path).resolve().parent
    location = asset["location"]
    path = Path(location["path"])
    resolved = (root / path).resolve() if location["kind"] == "project-relative" else path.resolve()
    if location["kind"] == "project-relative" and not resolved.is_relative_to(root):
        raise EngineError("PATH_INVALID", "Asset escapes the project directory")
    if not resolved.is_file() or resolved.stat().st_size != asset["byteSize"] or digest(resolved) != asset["sha256"]:
        raise EngineError("ASSET_CHANGED", f"Missing or changed asset: {asset['id']}")
    return resolved
