"""Inspect a local MV using the engine's validated timeline rules."""
import argparse
import json
import sys
from pathlib import Path

from kana_engine.media import inspect_video
from kana_engine.project import digest


def report(ratio, message):
    print(json.dumps({"progress": {"ratio": max(0, min(1, ratio)), "message": message}}, ensure_ascii=False), file=sys.stderr, flush=True)


def inspect(path):
    path = Path(path)
    report(0.01, "正在读取视频信息")
    timeline, info = inspect_video(path, lambda ratio, message: report(0.02 + 0.68 * ratio, message))
    report(0.72, "正在校验文件")
    checksum = digest(path, lambda ratio: report(0.72 + 0.27 * ratio, "正在校验文件"))
    video = next(s for s in info['streams'] if s['index'] == timeline['videoStreamIndex'])
    audio = next((s for s in info['streams'] if s['index'] == timeline['audioStreamIndex']), None)
    report(1, "素材检测完成")
    return {
        'durationUs': timeline['durationUs'], 'width': timeline['displayWidth'],
        'height': timeline['displayHeight'], 'videoCodec': video['codec_name'],
        'audioCodec': audio['codec_name'] if audio else None,
        'channels': audio.get('channels') if audio else None,
        'sampleRate': int(audio['sample_rate']) if audio else None,
        'frameRate': timeline['nominalFrameRate'], 'variableFrameRate': timeline['variableFrameRate'],
        'byteSize': path.stat().st_size, 'sha256': checksum,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('video', type=Path)
    args = parser.parse_args()
    print(json.dumps(inspect(args.video)))


if __name__ == "__main__":main()
