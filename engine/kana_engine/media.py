"""媒体探测、音频归一化和带字幕的视频导出。

Electron 通过 `python-runner.mjs` 启动：
- `scripts/inspect_media.py`：`inspect_video`
- `scripts/prepare_audio.py`：`inspect_video` + `normalized_audio`
- `scripts/export_review.py`：`inspect_video` + `export_video`
- `scripts/import_audio_lyrics.py` / `scripts/import_screen_lyrics.py` /
  `scripts/validate_s0.py` 也会调用探测或导出。
命令行 `kana_engine.cli` 的 `inspect` / `export` 子命令同样走本模块。

给 Go/Node 读者的概念：
- `from fractions import Fraction`：`Fraction` 是精确有理数。ffprobe 给出的
  时间戳是十进制字符串，用 `Fraction("1.001")` 可避免 float 累积误差。
- `with tempfile.TemporaryDirectory(...) as tmp:`：with-block 在进入时创建
  资源，离开（正常结束或异常）时自动清理。这里保证导出临时目录被删掉。
- `os.link(src, dst)`：创建硬链接。同一文件系统上这是原子操作，且目标已
  存在时会失败，因此不会覆盖预检之后突然出现的文件。
- `*, encoder="libx264"`：`*` 之后的参数必须用关键字传入。
"""

import csv
import json
import os
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

from .errors import EngineError
from .layout import build_layout
from .project import resolve_asset
from .runtime import executable, run


def probe(path):
    """用 ffprobe 读取容器的 streams 与 format，返回 JSON 对象。

    输入：path，媒体文件路径。
    输出：ffprobe `-of json` 解析后的 dict，含 `streams` 和 `format`。
    失败：ffprobe 缺失抛 `RUNTIME_MISSING`；进程失败抛 `MEDIA_FAILED`；
    超时抛 `PROCESS_TIMEOUT`。
    """
    return json.loads(run([executable("ffprobe"), "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)]))


def _frame_value(value):
    """把 ffprobe CSV 单元格规范成可用字符串；空值和 N/A 视为缺失。

    输入：value，CSV 字段或 `None`。
    输出：原字符串，或 `None`。
    失败：无。
    """
    return None if value in (None, "", "N/A") else value


def inspect_frames(path, stream_index, duration_hint=None, on_progress=None):
    """逐帧读取视频流的时间戳和时长，供计算 origin / duration / VFR。

    输入：
    - path：媒体路径。
    - stream_index：ffprobe 的视频流 index。
    - duration_hint：容器时长（秒），仅用于进度估算，可为 `None`。
    - on_progress：可选回调，参数为 0~0.99 的比例。
    输出：帧字典列表，字段为 `best_effort_timestamp_time`、
    `duration_time`、`pkt_duration_time`（字符串，单位秒）。
    失败：无法启动 ffprobe 或非零退出抛 `MEDIA_FAILED`；超过 300 秒抛
    `PROCESS_TIMEOUT`。
    """
    args = [executable("ffprobe"), "-v", "error", "-select_streams", str(stream_index), "-show_frames",
            "-show_entries", "frame=best_effort_timestamp_time,duration_time,pkt_duration_time", "-of", "csv=p=0", str(path)]
    try:
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except OSError as exc:
        raise EngineError("MEDIA_FAILED", "Unable to start ffprobe") from exc
    frames = []
    try:
        assert proc.stdout is not None
        for row in csv.reader(proc.stdout):
            if not row:
                continue
            # best_effort_timestamp_time 是解码后最可靠的显示时间戳（秒）。
            # 没有该字段的行无法进入时间轴，直接跳过。
            timestamp = _frame_value(row[0] if row else None)
            if timestamp is None:
                continue
            frames.append({
                "best_effort_timestamp_time": timestamp,
                "duration_time": _frame_value(row[1] if len(row) > 1 else None),
                "pkt_duration_time": _frame_value(row[2] if len(row) > 2 else None),
            })
            if on_progress and duration_hint:
                on_progress(min(0.99, max(0, float(timestamp) / duration_hint)))
        stderr = proc.stderr.read() if proc.stderr else ""
        code = proc.wait(timeout=300)
    except subprocess.TimeoutExpired as exc:
        proc.kill()
        raise EngineError("PROCESS_TIMEOUT", "Media process timed out") from exc
    if code:
        raise EngineError("MEDIA_FAILED", stderr[-4000:])
    return frames


def inspect_video(path, on_progress=None):
    """校验 S0 支持的视频，并生成工程用的时间轴元数据。

    输入：
    - path：视频路径。
    - on_progress：可选回调 `(ratio, message)`，ratio 为 0~1。
    输出：二元组 `(timeline, info)`。
    - timeline：工程 `media` 字段，时长与原点均为微秒（`durationUs`、
      `originPtsUs`）；`videoTimeBase` / `nominalFrameRate` 为分数。
    - info：原始 ffprobe JSON。
    失败：不是恰好一条视频流、HDR、无解码帧、缺末帧时长、多于一条音轨、
    旋转或非方形像素时抛 `MEDIA_UNSUPPORTED`。
    """
    if on_progress:
        on_progress(0.02, "正在读取视频信息")
    info = probe(path)
    # attached_pic 是封面图，不算真正的视频流。
    videos = [s for s in info["streams"] if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")]
    if len(videos) != 1:
        raise EngineError("MEDIA_UNSUPPORTED", "S0 requires exactly one video stream")
    video = videos[0]
    if video.get("color_transfer") in ("smpte2084", "arib-std-b67"):
        raise EngineError("MEDIA_UNSUPPORTED", "HDR tone mapping has not been validated")
    duration_hint = None
    try:
        duration_hint = float(info.get("format", {}).get("duration") or 0) or None
    except (TypeError, ValueError):
        duration_hint = None
    if on_progress:
        on_progress(0.08, "正在逐帧读取时长")
    frames = inspect_frames(path, video["index"], duration_hint, None if not on_progress else lambda ratio: on_progress(0.08 + 0.92 * ratio, "正在逐帧读取时长"))
    if not frames: raise EngineError("MEDIA_UNSUPPORTED", "No decoded video frames")
    # 原点取第一帧的 best-effort 时间戳。后续导出用 setpts 把画面平移到 0，
    # 音频用同一 origin 对齐，这样工程时间轴从 0 开始。
    origin = Fraction(frames[0]["best_effort_timestamp_time"])
    last = frames[-1]
    # FFprobe 4.x names the decoded frame duration pkt_duration_time.
    # 末帧时长：优先 duration_time；FFprobe 4.x 把解码帧时长写在
    # pkt_duration_time。总时长 = 末帧时间戳 + 末帧时长 - 原点。
    frame_duration = last.get("duration_time") or last.get("pkt_duration_time")
    if not frame_duration or frame_duration == "N/A":
        raise EngineError("MEDIA_UNSUPPORTED", "Missing final frame duration")
    duration = Fraction(last["best_effort_timestamp_time"]) + Fraction(frame_duration) - origin
    times = [Fraction(f["best_effort_timestamp_time"]) for f in frames]
    deltas = [b-a for a, b in zip(times, times[1:])]
    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    if len(audio) > 1: raise EngineError("MEDIA_UNSUPPORTED", "S0 requires explicit single-audio input")
    rotation = next((v.get("rotation", 0) for v in video.get("side_data_list", []) if "rotation" in v), 0)
    if rotation or Fraction(video.get("sample_aspect_ratio", "1:1").replace(":", "/")) != 1:
        raise EngineError("MEDIA_UNSUPPORTED", "Rotation/non-square pixels await a dedicated fixture")
    tb = Fraction(video["time_base"]); fps = Fraction(video["avg_frame_rate"])
    if on_progress:
        on_progress(1, "视频时长读取完成")
    return {"videoAssetId": "video", "videoStreamIndex": video["index"], "audioStreamIndex": audio[0]["index"] if audio else None,
        "durationUs": round(duration*1000000), "originPtsUs": round(origin*1000000),
        "videoTimeBase": {"numerator": tb.numerator, "denominator": tb.denominator},
        "nominalFrameRate": {"numerator": fps.numerator, "denominator": fps.denominator},
        # 相邻帧间隔差超过 2 个 time_base，视为可变帧率（VFR）。
        "variableFrameRate": bool(deltas and max(deltas)-min(deltas) > 2*tb), "displayWidth": video["width"], "displayHeight": video["height"],
        "rotationDegrees": 0, "colorSpace": "sdr"}, info


def timeline_audio_filter(timeline):
    origin = timeline["originPtsUs"]/1e6
    duration = timeline["durationUs"]/1e6
    # asetpts 把 PTS 减去 origin，使音频与平移后的视频共用 0 起点；
    # aresample first_pts=0 把重采样后的第一采样对齐到 0；
    # apad + atrim 把长度补齐或裁到工程 duration，避免音画尾差。
    return f"asetpts=PTS-({origin:.6f})/TB,aresample=48000:first_pts=0,apad,atrim=end={duration:.6f}"


def normalized_audio(source, target, timeline, audio_index):
    """按工程时间轴抽出并归一化音频：48 kHz、立体声、PCM s16le。

    输入：
    - source：源媒体路径。
    - target：输出 WAV 路径（调用方保证不存在；ffmpeg 使用 `-n`）。
    - timeline：`inspect_video` 返回的时间轴，含微秒 `originPtsUs` /
      `durationUs`。
    - audio_index：要映射的音频流 index。
    输出：无。写出 target。
    失败：ffmpeg 失败抛 `MEDIA_FAILED` / `PROCESS_TIMEOUT`。
    """
    filters = timeline_audio_filter(timeline)
    run([executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-copyts", "-i", str(source), "-map", f"0:{audio_index}", "-af", filters, "-ac", "2", "-c:a", "pcm_s16le", str(target)])


def _publish_export(outputs):
    """排他创建输出。若后一个文件发布失败，只撤销本次仍指向暂存文件的链接。"""
    published = []
    try:
        for staged, final in outputs:
            # Windows 刷盘需要可写句柄。
            with staged.open("r+b") as stream:
                os.fsync(stream.fileno())
            try:
                os.link(staged, final)
            except FileExistsError as exc:
                raise EngineError("OUTPUT_EXISTS", f"Choose an unused filename: {final.name}") from exc
            published.append((staged, final))
    except (OSError, EngineError):
        for staged, final in reversed(published):
            try:
                if os.path.samestat(staged.stat(), final.lstat()):
                    final.unlink()
            except FileNotFoundError:
                pass
        raise


def export_video(project_path, destination, *, encoder="libx264", vocal_starts=None, fill_words=None, fill_moras=None, overlays=None, karaoke=True, hold_ms=0, fill_lead_ms=0):
    """把已校验工程烧录成 MP4，并原子发布同名 `.ass` 与 `.layout.json`。

    输入：
    - project_path：工程 JSON 路径。
    - destination：输出 `.mp4` 路径。
    - encoder：`"libx264"` 或 `"h264_videotoolbox"`。
    - vocal_starts：可选，`lineId -> 开唱微秒`。传入后字幕按卡拉 OK 填色；
      不传则整句静态显示。
    - 视频、ASS 或排版文件任一已存在时拒绝导出。
    输出：字典 `{"video", "durationUs", "encoder", "projectRevision"}`。
    `durationUs` 为微秒。
    失败：扩展名不是 `.mp4`、输出已存在、输出会覆盖输入、时间轴与重新探测
    不一致、无音轨、外部音频不是单轨、输出轨或时长校验失败时抛
    `EngineError`。发布阶段的 `OSError` 会回滚已链接文件后原样抛出。
    """
    project_path, destination = Path(project_path), Path(destination)
    # 只解析目录，末级符号链接（包括断链）也算已存在，不能跟随链接导出。
    destination = destination.parent.resolve() / destination.name
    sidecars = [destination.with_suffix(".ass"), destination.with_suffix(".layout.json")]
    if destination.suffix.lower() != ".mp4": raise EngineError("INPUT_INVALID", "Output must have .mp4 extension")
    for target in [destination, *sidecars]:
        if target.is_symlink() or target.exists():
            raise EngineError("OUTPUT_EXISTS", f"Choose an unused filename: {target.name}")
    project = json.loads(project_path.read_text(encoding="utf-8"))
    layout, ass, font = build_layout(project_path, vocal_starts=vocal_starts, fill_words=fill_words, fill_moras=fill_moras,
                                     overlays=overlays, karaoke=karaoke, hold_ms=hold_ms, fill_lead_ms=fill_lead_ms)
    assets = {a["id"]: a for a in project["assets"]}
    media = project["media"]
    video_asset = assets[media["videoAssetId"]]
    audio_asset = assets[project["exportPreferences"]["audioAssetId"]]
    source = resolve_asset(project_path, video_asset)
    audio = resolve_asset(project_path, audio_asset)
    if destination in (source, audio, font): raise EngineError("PATH_INVALID", "Output would overwrite an input")
    # Reprobe the source to reject HDR/rotation or a stale timeline in this spike.
    # 导出前重新探测，拒绝 HDR/旋转，并确认工程里缓存的时间轴没有过期。
    observed, _ = inspect_video(source)
    for field in ("durationUs", "originPtsUs", "videoStreamIndex", "audioStreamIndex"):
        if observed[field] != media[field]: raise EngineError("INPUT_INVALID", f"Timeline mismatch: {field}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".kana-export-", dir=destination.parent) as tmp:
        tmp = Path(tmp)
        (tmp/"subtitles.ass").write_text(ass, encoding="utf-8")
        (tmp/"layout.json").write_text(json.dumps(layout, ensure_ascii=False, indent=2), encoding="utf-8")
        (tmp/"fonts").mkdir()
        (tmp/"fonts"/font.name).write_bytes(font.read_bytes())
        temporary = tmp/"video.mp4"
        duration, origin = media["durationUs"]/1e6, media["originPtsUs"]/1e6
        args = [executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-copyts", "-i", str(source)]
        if audio == source:
            if media["audioStreamIndex"] is None: raise EngineError("INPUT_INVALID", "Video has no audio")
            audio_input = f"0:{media['audioStreamIndex']}"
            # 内嵌音轨与视频共用 origin，偏移取负即可对齐到 0。
            offset = -origin
        else:
            args += ["-i", str(audio)]
            audios = [s for s in probe(audio)["streams"] if s["codec_type"] == "audio"]
            if len(audios) != 1: raise EngineError("INPUT_INVALID", "External audio requires exactly one audio stream")
            audio_input = f"1:{audios[0]['index']}"
            # 外部音频：工程记录的 timelineOffsetUs 再减去该文件自身的 start_time。
            offset = audio_asset["timelineOffsetUs"]/1e6 - float(audios[0].get("start_time", 0))
        width, height = project["style"]["canvasWidth"], project["style"]["canvasHeight"]
        # 视频：PTS 减 origin → 等比缩放到画布内 → 居中 pad → SAR=1 →
        # libass 烧录。音频：按 offset 平移 PTS，重采样到 48 kHz，再 pad/trim
        # 到工程时长。cwd 为临时目录，因此 ass 滤镜使用相对路径。
        filters = (
            f"[0:{media['videoStreamIndex']}]setpts=PTS-({origin:.6f})/TB,"
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,"
            "setsar=1,ass=subtitles.ass:fontsdir=fonts[v];"
            f"[{audio_input}]asetpts=PTS+({offset:.6f})/TB,aresample=48000:first_pts=0,apad,atrim=end={duration:.6f}[a]"
        )
        args += ["-filter_complex", filters, "-map", "[v]", "-map", "[a]", "-c:v", encoder]
        args += ["-crf", "18", "-preset", "fast"] if encoder == "libx264" else ["-b:v", "5M"]
        version = run([args[0], "-version"]).splitlines()[0]
        # FFmpeg 4.x 用 -vsync；更新版本改名为 -fps_mode。vfr 保留源片帧间隔。
        sync = "-vsync" if version.startswith((b"ffmpeg version 4.", b"ffmpeg version n4.")) else "-fps_mode"
        args += ["-pix_fmt", "yuv420p", sync, "vfr", "-c:a", "aac", "-b:a", "192k", "-t", f"{duration:.6f}", "-movflags", "+faststart", str(temporary)]
        run(args, cwd=tmp)
        info = probe(temporary)
        if len(info["streams"]) != 2 or {s["codec_type"] for s in info["streams"]} != {"video", "audio"}:
            raise EngineError("OUTPUT_INVALID", "Unexpected output tracks")
        if abs(float(info["format"]["duration"]) - duration) > 0.05:
            raise EngineError("OUTPUT_INVALID", "Output duration differs from project")
        # 完整解码一遍，确认输出可播放，而不是只看容器头。
        run([executable("ffmpeg"), "-v", "error", "-xerror", "-i", str(temporary), "-f", "null", "-"])
        # MP4 最后发布，编码期间新出现的任何同名文件也不会被覆盖。
        _publish_export([(tmp/"subtitles.ass", sidecars[0]), (tmp/"layout.json", sidecars[1]), (temporary, destination)])
    return {"video": str(destination), "durationUs": media["durationUs"], "encoder": encoder, "projectRevision": project["revision"]}
