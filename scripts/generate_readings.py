"""Generate dictionary readings for an immutable list of lyric occurrences.

命令：`python scripts/generate_readings.py <input.json> <output.json>`
打包后：`seiko-worker generate_readings.py <input.json> <output.json>`

调用方：Electron 生成流程（`generation.mjs`）在对齐之前，为每句歌词补词典读音。
开发者也可以对一份歌词 JSON 单独生成读音草稿。

输入：JSON 数组，每项至少含 `id` 与 `surface`（原文）。本脚本不改输入文件。
输出：新建 `output.json`（用独占创建模式 `open('x')`，已存在则失败）。
每项在原字段上增加 `readings`（词典提案）和 `confirmed: False`。

传入 `--check-audio 音轨 --model 模型` 时按行时间核对现有读音，输出 checked 和 changes。
网络：不需要。使用本地 fugashi / UniDic 和已安装的 Whisper 模型。

Python 语法（本文件首次说明）：
- 列表推导 `[expr for item in items]`：对每个元素生成新对象，得到新列表。
- `{**line, 'readings': ...}`：复制原 dict 再覆盖/新增键，不修改传入的 line。
- `open('x')`：独占创建；文件已存在时抛错，防止静默覆盖。
"""
import argparse
import json
import sys
from pathlib import Path

from kana_engine.readings import propose


def generate(lines):
    # propose(surface) 返回该句的读音片段列表；confirmed 固定为 False，需人工校对。
    return [{**line, 'readings': propose(line['surface']), 'confirmed': False} for line in lines]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--check-audio', type=Path, help='Check timed readings against a local audio track')
    parser.add_argument('--original-audio', type=Path, help='Original mix corresponding to the vocal stem')
    parser.add_argument('--model')
    args = parser.parse_args()
    lines = json.loads(args.input.read_text(encoding="utf-8"))
    if args.check_audio:
        from align_local import decode_audio
        from kana_engine.audio_readings import check_recording

        def progress(done, total):
            message = f"正在对比原注音和候选读音（{done}/{total}）"
            print(json.dumps({"progress": {"message": message}}), file=sys.stderr, flush=True)

        original = decode_audio(args.original_audio) if args.original_audio else None
        result = check_recording(lines, decode_audio(args.check_audio), args.model, original, progress)
    else:
        result = generate(lines)
    with args.output.open('x', encoding='utf-8') as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2)


if __name__ == "__main__":main()
