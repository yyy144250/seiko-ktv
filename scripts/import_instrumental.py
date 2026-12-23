"""把用户自备伴奏转成与视频等长的 WAV，并写校验报告。

命令：`python scripts/import_instrumental.py <audio> <stems_dir> --duration-us <微秒>`
打包后：`seiko-worker import_instrumental.py ...`

调用方：Electron 生成流程在用户选择「使用已导入伴奏」时调用。
输入：本地音频路径；输出目录必须尚不存在；`--duration-us` 为当前 MV 时长。
输出：`instrumental.wav`、空的人声占位不写；写 `report.json`（sha256、采样数、时长）。
时长与视频相差超过 50ms 时失败，不做变速拉伸。

网络：不需要。只调用本机 ffmpeg / ffprobe。
"""
import argparse
import hashlib
import json
from pathlib import Path

from kana_engine.errors import EngineError
from kana_engine.media import probe
from kana_engine.runtime import executable, run


def digest(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    parser.add_argument("stems", type=Path)
    parser.add_argument("--duration-us", required=True, type=int)
    args = parser.parse_args()
    if args.duration_us <= 0:
        raise EngineError("INPUT_INVALID", "视频时长无效")
    info = probe(args.audio)
    duration_us = round(float(info["format"]["duration"]) * 1e6)
    if abs(duration_us - args.duration_us) > 50_000:
        raise EngineError("ASSET_CHANGED", "导入伴奏与视频时长不一致，请使用与这支 MV 等长的伴奏")
    args.stems.mkdir(parents=True, exist_ok=False)
    target = args.stems / "instrumental.wav"
    run([executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-i", str(args.audio),
         "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", str(target)])
    converted = probe(target)
    converted_us = round(float(converted["format"]["duration"]) * 1e6)
    if abs(converted_us - args.duration_us) > 50_000:
        raise EngineError("ASSET_CHANGED", "转换后的伴奏与视频时长不一致")
    stream = next(item for item in converted["streams"] if item.get("codec_type") == "audio")
    sample_rate = int(stream["sample_rate"])
    channels = int(stream["channels"])
    samples = round(converted_us * sample_rate / 1e6)
    report = {
        "model": "imported-instrumental",
        "modelFiles": {},
        "artifacts": [{
            "file": "instrumental.wav",
            "sha256": digest(target),
            "samples": samples,
            "sampleRate": sample_rate,
            "channels": channels,
        }],
    }
    (args.stems / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"durationUs": converted_us, "sha256": report["artifacts"][0]["sha256"]}))


if __name__ == "__main__":
    try:
        main()
    except (EngineError, ValueError, OSError, KeyError, StopIteration) as error:
        print(json.dumps({"userError": str(error)[:400]}, ensure_ascii=False), file=__import__("sys").stderr)
        raise SystemExit(1)
