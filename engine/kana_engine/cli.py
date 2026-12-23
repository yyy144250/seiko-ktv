"""Kana Studio S0 命令行入口。

开发者可运行 `python -m kana_engine.cli` 或 `scripts/engine_entry.py`。
Electron 桌面端不走本 CLI，而是通过 `python-runner.mjs` 启动
`scripts/*.py`；那些脚本直接 import 引擎模块。本文件把 doctor / readings /
inspect / layout / export 收成稳定的 JSON stdout，失败时向 stderr 写
`{"error", "message"}` 并以退出码 1 结束。

给 Go/Node 读者的概念：
- `argparse`：标准库命令行解析，类似 Node 的 commander。
- `if __name__ == "__main__":`：仅在本文件被当作脚本执行时进入，被
  import 时不跑 `main()`。
- `sys.exit(main())`：把 `main` 的返回值当作进程退出码。
"""
import argparse
import json
import sys
from pathlib import Path

from .errors import EngineError
from .layout import build_layout
from .media import export_video, inspect_video
from .runtime import executable, libass_path


def main():
    """解析子命令并执行，成功时向 stdout 打印 JSON。

    输入：读取 `sys.argv`。子命令：
    - `doctor`：报告 ffmpeg / ffprobe / libass 路径，以及是否为打包进程。
    - `readings <text>`：调用词典提出读音候选。
    - `inspect <video>`：返回 `inspect_video` 的时间轴（微秒）。
    - `layout <project> <output>`：在新目录写出 layout.json 与 subtitles.ass。
    - `export <project> <output>`：导出 MP4；`--encoder` 可选 libx264 或
      h264_videotoolbox。
    输出：成功返回 0；失败打印错误 JSON 并返回 1。
    失败：`EngineError`、`OSError`、`ValueError` 会被捕获。layout 的输出
    目录必须尚不存在（`mkdir(..., exist_ok=False)`）。
    """
    parser = argparse.ArgumentParser(description="Kana Studio S0 local engine")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("doctor")
    readings = commands.add_parser("readings"); readings.add_argument("text")
    inspect = commands.add_parser("inspect"); inspect.add_argument("video")
    layout = commands.add_parser("layout"); layout.add_argument("project"); layout.add_argument("output")
    export = commands.add_parser("export"); export.add_argument("project"); export.add_argument("output")
    export.add_argument("--encoder", choices=["libx264", "h264_videotoolbox"], default="libx264")
    args = parser.parse_args()
    try:
        if args.command == "doctor":
            result = {"ffmpeg": executable("ffmpeg"), "ffprobe": executable("ffprobe"), "libass": libass_path(), "frozen": bool(getattr(sys, "frozen", False))}
        elif args.command == "readings":
            from .readings import propose
            result = {"surface": args.text, "candidates": propose(args.text)}
        elif args.command == "inspect": result = inspect_video(args.video)[0]
        elif args.command == "layout":
            data, script, _ = build_layout(args.project)
            output = Path(args.output); output.mkdir(parents=True, exist_ok=False)
            (output/"layout.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            (output/"subtitles.ass").write_text(script, encoding="utf-8")
            result = {"output": str(output)}
        else: result = export_video(args.project, args.output, encoder=args.encoder)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (EngineError, OSError, ValueError) as exc:
        print(json.dumps({"error": getattr(exc, "code", "IO_ERROR"), "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
