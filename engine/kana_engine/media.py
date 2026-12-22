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
    return json.loads(run([executable("ffprobe"), "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)]))


def _frame_value(value):
    return None if value in (None, "", "N/A") else value


def inspect_frames(path, stream_index, duration_hint=None, on_progress=None):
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
    if on_progress:
        on_progress(0.02, "正在读取视频信息")
    info = probe(path)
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
    origin = Fraction(frames[0]["best_effort_timestamp_time"])
    last = frames[-1]
    # FFprobe 4.x names the decoded frame duration pkt_duration_time.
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
        "variableFrameRate": bool(deltas and max(deltas)-min(deltas) > 2*tb), "displayWidth": video["width"], "displayHeight": video["height"],
        "rotationDegrees": 0, "colorSpace": "sdr"}, info


def normalized_audio(source, target, timeline, audio_index):
    origin = timeline["originPtsUs"]/1e6
    duration = timeline["durationUs"]/1e6
    filters = f"asetpts=PTS-({origin:.6f})/TB,aresample=48000:first_pts=0,apad,atrim=end={duration:.6f}"
    run([executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-copyts", "-i", str(source), "-map", f"0:{audio_index}", "-af", filters, "-ac", "2", "-c:a", "pcm_s16le", str(target)])


def export_video(project_path, destination, *, encoder="libx264", vocal_starts=None, replace=False):
    project_path, destination = Path(project_path), Path(destination).resolve()
    sidecars = [destination.with_suffix(".ass"), destination.with_suffix(".layout.json")]
    if destination.suffix.lower() != ".mp4": raise EngineError("INPUT_INVALID", "Output must have .mp4 extension")
    if not replace and any(p.exists() or p.is_symlink() for p in [destination, *sidecars]): raise EngineError("OUTPUT_EXISTS", "Choose an unused video and sidecar filename")
    project = json.loads(project_path.read_text())
    layout, ass, font = build_layout(project_path, vocal_starts=vocal_starts)
    assets = {a["id"]: a for a in project["assets"]}
    media = project["media"]
    video_asset = assets[media["videoAssetId"]]
    audio_asset = assets[project["exportPreferences"]["audioAssetId"]]
    source = resolve_asset(project_path, video_asset)
    audio = resolve_asset(project_path, audio_asset)
    if destination in (source, audio, font): raise EngineError("PATH_INVALID", "Output would overwrite an input")
    # Reprobe the source to reject HDR/rotation or a stale timeline in this spike.
    observed, _ = inspect_video(source)
    for field in ("durationUs", "originPtsUs", "videoStreamIndex", "audioStreamIndex"):
        if observed[field] != media[field]: raise EngineError("INPUT_INVALID", f"Timeline mismatch: {field}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".kana-export-", dir=destination.parent) as tmp:
        tmp = Path(tmp)
        (tmp/"subtitles.ass").write_text(ass)
        (tmp/"layout.json").write_text(json.dumps(layout, ensure_ascii=False, indent=2))
        (tmp/"fonts").mkdir()
        (tmp/"fonts"/font.name).write_bytes(font.read_bytes())
        temporary = tmp/"video.mp4"
        duration, origin = media["durationUs"]/1e6, media["originPtsUs"]/1e6
        args = [executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-copyts", "-i", str(source)]
        if audio == source:
            if media["audioStreamIndex"] is None: raise EngineError("INPUT_INVALID", "Video has no audio")
            audio_input = f"0:{media['audioStreamIndex']}"
            offset = -origin
        else:
            args += ["-i", str(audio)]
            audios = [s for s in probe(audio)["streams"] if s["codec_type"] == "audio"]
            if len(audios) != 1: raise EngineError("INPUT_INVALID", "External audio requires exactly one audio stream")
            audio_input = f"1:{audios[0]['index']}"
            offset = audio_asset["timelineOffsetUs"]/1e6 - float(audios[0].get("start_time", 0))
        width, height = project["style"]["canvasWidth"], project["style"]["canvasHeight"]
        filters = (
            f"[0:{media['videoStreamIndex']}]setpts=PTS-({origin:.6f})/TB,"
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,"
            "setsar=1,ass=subtitles.ass:fontsdir=fonts[v];"
            f"[{audio_input}]asetpts=PTS+({offset:.6f})/TB,aresample=48000:first_pts=0,apad,atrim=end={duration:.6f}[a]"
        )
        args += ["-filter_complex", filters, "-map", "[v]", "-map", "[a]", "-c:v", encoder]
        args += ["-crf", "18", "-preset", "fast"] if encoder == "libx264" else ["-b:v", "5M"]
        version = run([args[0], "-version"]).splitlines()[0]
        sync = "-vsync" if version.startswith((b"ffmpeg version 4.", b"ffmpeg version n4.")) else "-fps_mode"
        args += ["-pix_fmt", "yuv420p", sync, "vfr", "-c:a", "aac", "-b:a", "192k", "-t", f"{duration:.6f}", "-movflags", "+faststart", str(temporary)]
        run(args, cwd=tmp)
        info = probe(temporary)
        if len(info["streams"]) != 2 or {s["codec_type"] for s in info["streams"]} != {"video", "audio"}:
            raise EngineError("OUTPUT_INVALID", "Unexpected output tracks")
        if abs(float(info["format"]["duration"]) - duration) > 0.05:
            raise EngineError("OUTPUT_INVALID", "Output duration differs from project")
        run([executable("ffmpeg"), "-v", "error", "-xerror", "-i", str(temporary), "-f", "null", "-"])
        # Publish the MP4 last. Hardlinks are atomic and never clobber a path
        # that appeared after preflight. Desktop replace uses a staged file so a
        # failed publish does not delete the previous export first.
        published = []
        try:
            for source_file, final in [(tmp/"subtitles.ass", sidecars[0]), (tmp/"layout.json", sidecars[1]), (temporary, destination)]:
                with source_file.open("rb") as stream: os.fsync(stream.fileno())
                if replace and (final.exists() or final.is_symlink()):
                    staged = final.with_name("." + final.name + ".seiko-new")
                    if staged.exists() or staged.is_symlink(): staged.unlink()
                    os.link(source_file, staged)
                    os.replace(staged, final)
                else:
                    os.link(source_file, final)
                published.append((source_file, final))
        except OSError:
            for source_file, final in reversed(published):
                if final.exists() and os.path.samefile(source_file, final): final.unlink()
            raise
    return {"video": str(destination), "durationUs": media["durationUs"], "encoder": encoder, "projectRevision": project["revision"]}
