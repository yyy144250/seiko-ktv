"""Prepare mono analysis audio with the project's existing time-origin rules.

命令：`python scripts/prepare_audio.py <video> <output_dir>`
打包后：`seiko-worker prepare_audio.py <video> <output_dir>`

调用方：Electron 生成流程（`generation.mjs`）和校对里的局部重对齐（`main.mjs`）。
开发者也可以单独准备分析音轨。

输入：本地视频路径；输出目录必须尚不存在（`mkdir(..., exist_ok=False)`）。
输出：目录内写入 `normalized.wav`（按项目时间原点对齐的规范化音频）、
`audio.wav`（16 kHz 单声道 PCM，供 ASR/对齐）、`timeline.json`；
stdout 打印 `{"durationUs", "audio"}`。

网络：不需要。只调用本机 ffmpeg 和引擎的媒体检查。

Python 语法（本文件首次说明）：
- `Path.mkdir(parents=True, exist_ok=False)`：创建目录；已存在则失败，避免覆盖上次产物。
- `json.dumps(...) + '\\n'` 再 `write_text`：把对象写成带换行的 JSON 文件。
"""
import argparse
import json
from pathlib import Path
from kana_engine.media import inspect_video, normalized_audio
from kana_engine.runtime import executable, run

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('video', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    timeline, _ = inspect_video(args.video)
    if timeline['audioStreamIndex'] is None:
        raise ValueError('Video has no audio track')
    # 先按视频时间轴抽出规范化音轨，再降采样成分析用的 16 kHz 单声道。
    normalized_audio(args.video, args.output/'normalized.wav', timeline, timeline['audioStreamIndex'])
    # ffmpeg：-n 禁止覆盖已有文件；-ar/-ac 指定采样率和声道；pcm_s16le 为 16-bit PCM。
    run([executable('ffmpeg'), '-v', 'error', '-nostdin', '-n', '-i', str(args.output/'normalized.wav'),
         '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', str(args.output/'audio.wav')])
    (args.output/'timeline.json').write_text(json.dumps(timeline, indent=2)+'\n')
    print(json.dumps({'durationUs': timeline['durationUs'], 'audio': str(args.output/'audio.wav')}))

if __name__ == "__main__":main()
