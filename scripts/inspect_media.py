"""Inspect a local MV using the engine's validated timeline rules.

命令：`python scripts/inspect_media.py <video>`
打包后：`seiko-worker inspect_media.py <video>`

调用方：Electron 主进程（`main.mjs`）在用户选择或重新检测 MV 时调用。
开发者也可以直接跑本脚本查看素材元数据。

输入：本地视频路径。
输出：stdout 一行 JSON，含时长、分辨率、编解码、声道、采样率、帧率、是否可变帧率、
文件大小和 sha256。stderr 可输出 `{"progress": {"ratio", "message"}}` 行，供 UI 显示进度。

网络：不需要。只读本地文件，并调用本机 ffmpeg/ffprobe。

Python 语法（本文件首次说明）：
- `argparse`：解析命令行参数；`description=__doc__` 把本模块说明当作 `--help` 文本。
- `Path`：面向对象的路径，比手写字符串拼接更安全。
- `json.dumps`：把 Python 对象编成 JSON 字符串。
- `if __name__ == "__main__"`：仅直接运行本文件时调用 `main()`。
"""
import argparse
import json
import sys
from pathlib import Path

from kana_engine.media import inspect_video
from kana_engine.project import digest


def report(ratio, message):
    # 进度走 stderr，避免和 stdout 上的最终 JSON 混在一起。
    # Electron 的 python-runner 按行解析 stderr 里的 progress 对象。
    print(json.dumps({"progress": {"ratio": max(0, min(1, ratio)), "message": message}}, ensure_ascii=False), file=sys.stderr, flush=True)


def inspect(path):
    path = Path(path)
    report(0.01, "正在读取视频信息")
    # inspect_video 返回项目时间轴规则下的 timeline，以及 ffprobe 的原始 info。
    # lambda 把引擎内部 0~1 的进度映射到本任务 0.02~0.70 这一段。
    timeline, info = inspect_video(path, lambda ratio, message: report(0.02 + 0.68 * ratio, message))
    report(0.72, "正在校验文件")
    checksum = digest(path, lambda ratio: report(0.72 + 0.27 * ratio, "正在校验文件"))
    # next(...) 取生成器的第一个匹配项；视频流必须存在，音轨可以没有。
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
