"""Build an editable draft from independent text and audio-alignment artifacts.

命令：`python scripts/import_audio_lyrics.py <video> <text.json> <timing.json> <instrumental> <output_dir> [--bottom-margin N]`

调用方：开发者 / 实验流水线。把「歌词文本产物」和「对齐时间产物」合成一份可编辑项目草稿。
Electron 桌面生成流程不走本脚本；打包 worker 的 allowlist 也不包含它。

输入：视频、文本 JSON（ASR 数组，或带来源信息的 candidate）、对齐 candidates JSON、伴奏 WAV。
输出目录必须尚不存在。写出 `project.json`、`lyrics.txt`、`lyrics.srt`；
stdout 打印项目路径和行数。所有行 `confirmed` 为 False。

网络：不需要。只读本地文件并调用 ffprobe/引擎校验。

时间戳无效或文本与对齐 ID 对不上时直接失败，不做钳位、不丢行。

Python 语法（本文件首次说明）：
- `uuid4().hex`：随机 UUID 的十六进制字符串，用作项目 id。
- `zip(a, b, strict=True)`：并行遍历两个序列；长度不一致则报错（Python 3.10+）。
- 列表推导里的条件过滤：用来合并「来源里已有的读音」和「词典补上的、不重叠的读音」。
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
from uuid import uuid4

from kana_engine.errors import EngineError
from kana_engine.media import inspect_video, probe
from kana_engine.project import digest, validate
from kana_engine.readings import propose
from kana_engine.runtime import resource_root


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("text", type=Path)
    parser.add_argument("timing", type=Path)
    parser.add_argument("instrumental", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--bottom-margin", type=int, default=72)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    text_data = json.loads(args.text.read_text())
    if isinstance(text_data, list):
        lines, kind, source_url = text_data, "asr", None
    else:
        source = text_data.get("candidate", text_data)
        lines, kind, source_url = source["lines"], source["source"], source.get("url")
    timing = json.loads(args.timing.read_text())
    cues = {c["id"]: c for c in timing}
    if len(cues) != len(timing) or set(cues) != {line["id"] for line in lines}:
        raise EngineError("ALIGNMENT_INCOMPLETE", "Text and timing line IDs do not match")
    timeline, _ = inspect_video(args.video)
    project = json.loads((resource_root()/"docs/contracts/examples/project.json").read_text(encoding="utf-8"))
    now = datetime.now(timezone.utc).isoformat()
    project.update(id=f"audio-{uuid4().hex}", name=args.video.stem+"（音频草稿）", createdAt=now, updatedAt=now,
                   media=timeline, assets=[], lines=[], cues=[])
    font = resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    duration = round(float(probe(args.instrumental)["format"]["duration"])*1e6)
    for identity, role, path, length, origin in [
        ("video", "source-video", args.video, timeline["durationUs"], "user"),
        ("font", "font", font, None, "bundled"),
        ("instrumental", "instrumental", args.instrumental, duration, "generated"),
        ("text-source", "lyric-source", args.text, None, "generated"),
        ("timing-source", "lyric-source", args.timing, None, "generated"),
    ]:
        project["assets"].append({"id": identity, "role": role, "origin": origin,
                                  "location": {"kind": "external", "path": str(path.resolve())},
                                  "sha256": digest(path), "byteSize": path.stat().st_size,
                                  "durationUs": length, "timelineOffsetUs": 0, "artifactId": None})
    scale = timeline["displayHeight"]/1080
    project["style"].update(canvasWidth=timeline["displayWidth"], canvasHeight=timeline["displayHeight"],
                            fontAssetId="font", fontSizePx=60*scale, rubySizePx=28*scale,
                            safeMarginXPx=100*scale, safeMarginYPx=args.bottom_margin)
    project["exportPreferences"]["audioAssetId"] = "instrumental"
    text_source = {"kind": kind, "assetId": "text-source", "url": source_url,
                   "providerVersion": "audio-lyrics-draft-1", "modifiedByUser": False}
    cue_source = {"kind": "alignment", "assetId": "timing-source", "url": None,
                  "providerVersion": "stable-ts-2.19.1-mlx", "modifiedByUser": False}
    for index, line in enumerate(lines):
        cue = cues[line["id"]]
        if line["surface"] != cue["surface"]:
            raise EngineError("SOURCE_MISMATCH", "Text changed after alignment")
        readings = []
        explicit = line.get("readings", [])
        for j, reading in enumerate(explicit + [r for r in propose(line["surface"]) if all(r["end"] <= e["start"] or r["start"] >= e["end"] for e in explicit)]):
            readings.append({"id": f"r-{index}-{j}", **{k: reading[k] for k in ("start", "end", "reading")},
                             "confirmed": False, "locked": False,
                             "source": text_source if j < len(explicit) else {
                                 "kind": "dictionary", "assetId": None, "url": None,
                                 "providerVersion": "fugashi-1.5.2-unidic-lite-1.0.8", "modifiedByUser": False}})
        project["lines"].append({"id": line["id"], "order": index, "surface": line["surface"],
                                  "paragraphBreakBefore": line.get("paragraphBreakBefore", False),
                                  "source": text_source, "status": "draft", "readings": readings,
                                  "issues": list(dict.fromkeys(line.get("issues", []) + ["text-needs-review", "readings-needs-review"]))})
        project["cues"].append({"id": f"cue-{index}", "lineId": line["id"],
                                 "startUs": cue["startUs"], "endUs": cue["endUs"], "source": cue_source,
                                 "confirmed": False, "locked": False, "issues": cue["issues"], "providerScore": None})
    # Invalid or missing times block import; no timestamp clamping or omission.
    validate(project, for_export=True)
    (args.output/"project.json").write_text(json.dumps(project, ensure_ascii=False, indent=2)+"\n")
    (args.output/"lyrics.txt").write_text("\n".join(l["surface"] for l in lines)+"\n")
    def stamp(us):
        seconds, ms = divmod(us//1000, 1000)
        minutes, seconds = divmod(seconds, 60)
        hours, minutes = divmod(minutes, 60)
        return f"{hours:02}:{minutes:02}:{seconds:02},{ms:03}"
    (args.output/"lyrics.srt").write_text("\n\n".join(
        f"{i+1}\n{stamp(c['startUs'])} --> {stamp(c['endUs'])}\n{line['surface']}"
        for i, (line, c) in enumerate(zip(project["lines"], project["cues"], strict=True)))+"\n")
    print(json.dumps({"project": str(args.output/"project.json"), "lines": len(lines), "confirmed": False}))


if __name__ == "__main__":
    main()
