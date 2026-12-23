"""Generate owned synthetic media and verify real subtitle exports and timing.

命令：`python scripts/validate_s0.py [--output outputs/s0]`

调用方：开发者做 S0 媒体/导出验收。Electron 与打包流水线都不调用本脚本。
输出目录必须尚不存在。

输入：无外部 MV。脚本用 ffmpeg lavfi 自己生成合成视频和音频脉冲，以及一份合成伴奏。
输出：各用例的 mkv/mp4、project JSON、抽帧 PNG、对比图 `comparison.png`、`report.json`；
stdout 打印同一份 report。同步误差超阈值则断言失败。

网络：不需要。

合成素材说明：原声音频是 600 Hz 脉冲，替换用伴奏是 1200 Hz 脉冲。
导出后测量画面白块与音频脉冲的时间差，用来验证时间轴和换轨，而不是评估分离或对齐质量。
用例覆盖：恒定帧率、时间戳平移、可变帧率 + 替换伴奏。

Python 语法（本文件首次说明）：
- `*, shifted=False`：星号后面的参数只能用关键字传入，避免位置参数传错。
- `copy` 模块未在本文件使用业务逻辑里改对象别名；项目 dict 由 `make_project` 新建。
- `np.r_[True, values[:-1] <= 200]`：把「前一采样」拼到当前序列前，用来找上升沿。
"""
import argparse
import copy
import json
import platform
import shutil
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

from kana_engine.media import export_video, inspect_video, normalized_audio, probe
from kana_engine.project import digest, validate
from kana_engine.runtime import executable, resource_root, run


def source_record():
    return {"kind": "manual", "assetId": None, "url": None, "providerVersion": None, "modifiedByUser": True}


def make_project(source, font, audio=None, mode="ruby"):
    timeline, _ = inspect_video(source)
    template = json.loads((resource_root()/"docs/contracts/examples/project.json").read_text(encoding="utf-8"))
    template.update(id="s0-project", name="Kana Studio · 合成媒体验证", media=timeline, assets=[], lines=[], cues=[])
    for identity, role, file, duration in [("video", "source-video", source, timeline["durationUs"]), ("font", "font", font, None)]:
        template["assets"].append({"id": identity, "role": role, "origin": "user", "location": {"kind": "external", "path": str(file.resolve())}, "sha256": digest(file), "byteSize": file.stat().st_size, "durationUs": duration, "timelineOffsetUs": 0, "artifactId": None})
    template["exportPreferences"]["audioAssetId"] = "video"
    if audio:
        template["assets"].append({"id": "instrumental", "role": "instrumental", "origin": "user", "location": {"kind": "external", "path": str(audio.resolve())}, "sha256": digest(audio), "byteSize": audio.stat().st_size, "durationUs": timeline["durationUs"], "timelineOffsetUs": 0, "artifactId": None})
        template["exportPreferences"]["audioAssetId"] = "instrumental"
    s = template["style"]
    s.update(mode=mode, canvasWidth=960, canvasHeight=540, fontAssetId="font", fontSizePx=44, rubySizePx=22, rubyGapPx=6, lineGapPx=16, outlinePx=1.5, safeMarginXPx=50, safeMarginYPx=40)
    samples = [
        ("今日は静かな朝です", [(0,2,"きょう"),(3,4,"しず"),(6,7,"あさ")]),
        ("明日の空を見上げよう", [(0,2,"あした"),(3,4,"そら"),(5,7,"みあ")]),
        ("小さな夢を大切に育てる\n新しい世界へ歩いていく", [(0,1,"ちい"),(3,4,"ゆめ"),(5,7,"たいせつ"),(8,9,"そだ"),(12,13,"あたら"),(15,17,"せかい"),(18,19,"ある")]),
    ]
    for i, (surface, readings) in enumerate(samples):
        line_id = f"line-{i}"
        template["lines"].append({"id": line_id, "order": i, "surface": surface, "paragraphBreakBefore": False, "source": source_record(), "status": "reviewed", "issues": [], "readings": [{"id": f"r-{i}-{j}", "start": a, "end": b, "reading": reading, "source": source_record(), "confirmed": True, "locked": True} for j, (a,b,reading) in enumerate(readings)]})
        template["cues"].append({"id": f"cue-{i}", "lineId": line_id, "startUs": (i*2)*1000000, "endUs": min((i*2+2)*1000000, timeline["durationUs"]), "source": source_record(), "confirmed": True, "locked": True, "issues": [], "providerScore": None})
    return validate(template, for_export=True)


def generate_fixture(target, *, shifted=False, vfr=False):
    # Original audio: 600 Hz. Replacement instrumental: 1200 Hz; both are
    # synthetic sync pulses, not a claimed vocal-separation result.
    pulses = "between(t,0.75,0.83)+between(t,2.75,2.83)+between(t,4.75,4.83)"
    video = "color=c=0x162235:s=960x540:r=30:d=6,drawbox=x=40:y=40:w=80:h=80:color=white:t=fill:enable='" + pulses + "'"
    # Delay source audio by 250 ms while retaining pulse positions relative to video.
    audio = "aevalsrc='0.45*sin(2*PI*600*t)*(between(t,0.5,0.58)+between(t,2.5,2.58)+between(t,4.5,4.58))':s=48000:d=5.75"
    vfilters = []
    if vfr: vfilters.append("select='if(lt(t,3),1,not(mod(n,2)))'")
    vfilters.append("setpts=PTS+5/TB" if shifted else "setpts=PTS")
    afilter = "asetpts=PTS+5.25/TB" if shifted else "asetpts=PTS+0.25/TB"
    run([executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i", video, "-f", "lavfi", "-i", audio,
        "-filter_complex", f"[0:v]{','.join(vfilters)}[v];[1:a]{afilter}[a]", "-map", "[v]", "-map", "[a]", "-c:v", "ffv1", "-c:a", "pcm_s16le", "-fps_mode", "vfr", "-avoid_negative_ts", "disabled", str(target)])


def make_instrumental(target):
    expression = "aevalsrc='0.45*sin(2*PI*1200*t)*(between(t,0.75,0.83)+between(t,2.75,2.83)+between(t,4.75,4.83))':s=48000:d=6"
    run([executable("ffmpeg"), "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i", expression, "-ac", "2", "-c:a", "pcm_s16le", str(target)])


def sync_metrics(video):
    # Crop only the sync square; subtitles cannot contaminate measurement.
    pixels = run([executable("ffmpeg"), "-v", "error", "-i", str(video), "-vf", "crop=80:80:40:40,scale=1:1,format=gray", "-fps_mode", "passthrough", "-f", "rawvideo", "-"])
    frames = json.loads(run([executable("ffprobe"), "-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(video)]))["frames"]
    values = np.frombuffer(pixels, dtype=np.uint8)
    if len(values) != len(frames): raise AssertionError("Frame timestamp mismatch")
    starts = np.where((values > 200) & np.r_[True, values[:-1] <= 200])[0]
    visual = [float(frames[int(i)]["best_effort_timestamp_time"]) for i in starts]
    audio = np.frombuffer(run([executable("ffmpeg"), "-v", "error", "-i", str(video), "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"]), dtype=np.float32)
    # 2ms RMS blocks suppress individual carrier oscillations and codec noise.
    block = 96
    rms = np.sqrt(np.mean(audio[:len(audio)//block*block].reshape(-1, block)**2, axis=1))
    starts = np.where((rms > 0.1) & np.r_[True, rms[:-1] <= 0.1])[0]
    acoustic = [int(i)*block/48000 for i in starts]
    if len(visual) != 3 or len(acoustic) != 3:
        raise AssertionError(f"Expected 3 sync events, got {visual}, {acoustic}")
    deltas = [(a-v)*1000 for a,v in zip(acoustic, visual)]
    frequencies = []
    for a in acoustic:
        segment = audio[int((a+.01)*48000):int((a+.06)*48000)]
        frequencies.append(float(np.fft.rfftfreq(len(segment), 1/48000)[np.argmax(abs(np.fft.rfft(segment)))]))
    frame_times = [float(f["best_effort_timestamp_time"]) for f in frames]
    tolerance_ms = max(40, max(b-a for a,b in zip(frame_times,frame_times[1:]))*1000)
    # A 15 fps VFR section can only display an event on its next frame.
    # Check pulse clock separately to distinguish quantization from audio drift.
    pulse_errors = [(a-e)*1000 for a,e in zip(acoustic,[.75,2.75,4.75])]
    result = {"visualSeconds": visual, "audioSeconds": acoustic, "audioMinusVideoMs": deltas, "maxAbsOffsetMs": max(abs(d) for d in deltas), "frameToleranceMs": tolerance_ms, "audioPulseClockErrorMs": pulse_errors, "pulseFrequenciesHz": frequencies, "durationSeconds": float(probe(video)["format"]["duration"])}
    if result["maxAbsOffsetMs"] > tolerance_ms + .1 or max(abs(e) for e in pulse_errors)>4: raise AssertionError(result)
    return result


def main():
    parser = argparse.ArgumentParser(); parser.add_argument("--output", default="outputs/s0")
    args = parser.parse_args()
    output = Path(args.output).resolve(); output.mkdir(parents=True, exist_ok=False)
    font = resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    instrumental = output/"synthetic-instrumental.wav"; make_instrumental(instrumental)
    report = {"createdAt": datetime.now(timezone.utc).isoformat(), "platform": platform.platform(), "architecture": platform.machine(), "ffmpeg": run([executable("ffmpeg"), "-version"]).decode().splitlines()[0], "fontSha256": digest(font), "cases": [], "limitations": ["Synthetic pulses, not song separation/alignment quality", "Local development environment, not a clean Mac", "No signed desktop app"]}
    for name, shifted, vfr, replace in [("cfr-original", False, False, False), ("shifted-original", True, False, False), ("shifted-vfr-replacement", True, True, True)]:
        source = output/f"{name}.mkv"; generate_fixture(source, shifted=shifted, vfr=vfr)
        project = make_project(source, font, instrumental if replace else None)
        project_path = output/f"{name}.project.json"; project_path.write_text(json.dumps(project, ensure_ascii=False, indent=2))
        target = output/f"{name}.mp4"; export_video(project_path, target)
        metrics = sync_metrics(target)
        expected = 1200 if replace else 600
        if any(abs(f-expected)>30 for f in metrics["pulseFrequenciesHz"]): raise AssertionError("Wrong audio track")
        audio_path = output/f"{name}.normalized.wav"
        normalized_audio(source, audio_path, project["media"], project["media"]["audioStreamIndex"])
        report["cases"].append({"name": name, "sourceOriginUs": project["media"]["originPtsUs"], "sourceVariableFrameRate": project["media"]["variableFrameRate"], "audioReplaced": replace, **metrics})
        for second in (1,3,5):
            run([executable("ffmpeg"), "-v", "error", "-n", "-ss", str(second), "-i", str(target), "-frames:v", "1", str(output/f"{name}-{second}.png")])
        if replace:
            project["style"]["mode"] = "parentheses"
            project["style"]["fontSizePx"] = 32
            parentheses = output/"parentheses.project.json"; parentheses.write_text(json.dumps(project, ensure_ascii=False, indent=2))
            export_video(parentheses, output/"parentheses.mp4")
            run([executable("ffmpeg"), "-v", "error", "-n", "-ss", "1", "-i", str(output/"parentheses.mp4"), "-frames:v", "1", str(output/"parentheses.png")])
    # Display two actual exported frames together for visual QA (no generated imagery).
    top = Image.open(output/"shifted-vfr-replacement-1.png")
    bottom = Image.open(output/"parentheses.png")
    sheet = Image.new("RGB", (top.width, top.height+bottom.height)); sheet.paste(top,(0,0)); sheet.paste(bottom,(0,top.height)); sheet.save(output/"comparison.png")
    (output/"report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__": main()
