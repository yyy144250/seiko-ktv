# 覆盖：引擎侧项目校验、ASS 排版、导出安全、视频探测进度，以及卡拉 OK 填色默认关闭。
# pytest 会自动收集以 test_ 开头的函数。@pytest.fixture 给测试准备共享数据。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

import copy
import json
from pathlib import Path

import pytest

from kana_engine.ass import escaped, timestamp
from kana_engine.errors import EngineError
from kana_engine.layout import groups, build_layout
from kana_engine.project import digest, resolve_asset, validate
from kana_engine.readings import propose
from kana_engine.runtime import resource_root


@pytest.fixture
def project():
    return json.loads((resource_root()/"docs/contracts/examples/project.json").read_text(encoding="utf-8"))


# Windows 盘符绝对路径也是合法的外部素材位置，导出时不能只接受 POSIX 的 /...。
def test_windows_drive_letter_external_path(project):
    project["assets"][0]["location"] = {"kind": "external", "path": r"D:\media\song.mp4"}
    validate(project)
    project["assets"][0]["location"]["path"] = "D:/media/song.mp4"
    validate(project)


# 同一行里的注音区间不能互相重叠。
def test_invalid_reading_overlap(project):
    project["lines"][0]["readings"][1]["start"] = 1
    with pytest.raises(EngineError, match="Overlapping"): validate(project)


# 注音边界按 Unicode 码点计算，但不能切开组合字形（例如 emoji 序列）。
def test_codepoint_and_grapheme_boundary(project):
    line = project["lines"][0]
    line["surface"] = "𠮷野👩‍💻"
    line["readings"] = [dict(line["readings"][0], start=0, end=2, reading="よしの")]
    validate(project)
    line["readings"][0].update(start=2, end=3)
    with pytest.raises(EngineError, match="split-grapheme"): validate(project)


# 导出时 ASS 按厘秒取整，取整后重叠的 cue 必须报错，不能静默合并。
def test_ass_quantization_overlap(project):
    second = copy.deepcopy(project["lines"][0]); second.update(id="line-2", order=1, readings=[])
    project["lines"].append(second)
    project["cues"][0].update(startUs=1000,endUs=2000)
    second_cue=copy.deepcopy(project["cues"][0]); second_cue.update(id="cue-2",lineId="line-2",startUs=3000,endUs=4000)
    project["cues"].append(second_cue)
    with pytest.raises(EngineError, match="quantization"): validate(project,for_export=True)


# 歌词里的花括号要转义，防止被当成 ASS 指令；时间戳格式也要稳定。
def test_no_ass_injection():
    assert escaped("{text}") == r"\{text\}"
    with pytest.raises(EngineError): escaped(r"{\pos(0,0)}")
    assert timestamp(360001) == "1:00:00.01"


# 注音展示模式只改变输出形态，不能改写原始歌词行。
def test_modes_preserve_original(project):
    line=project["lines"][0]; before=copy.deepcopy(line)
    assert groups(line,"ruby")[0] == ("今日","きょう")
    assert groups(line,"parentheses")[0] == ("今日（きょう）",None)
    assert line==before


# 项目内相对路径如果是指向库外的符号链接，解析资源时必须拒绝。
def test_symlink_escape(tmp_path):
    outside=tmp_path/"outside"; outside.write_text("x")
    root=tmp_path/"project";root.mkdir();(root/"link").symlink_to(outside)
    asset={"id":"a","location":{"kind":"project-relative","path":"link"},"byteSize":1,"sha256":digest(outside)}
    with pytest.raises(EngineError,match="escapes"):resolve_asset(root/"project.json",asset)


# 词典给出的是假名读音，不是罗马音；候选默认未确认。
def test_dictionary_uses_kana_not_pronunciation():
    candidates=propose("今日は静かな朝です")
    assert candidates[0]["reading"]=="きょう"
    assert next(r for r in candidates if r["start"]==3)["reading"]=="しず"
    assert not any(r["confirmed"] for r in candidates)


# 真实 libass 排版要落在安全边距内；默认脚本不含卡拉 OK 填色，只有传入人声起点才打开 \kf。
def test_real_libass_layout_and_overflow(project,tmp_path):
    font=resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    asset=project["assets"][1];asset.update(location={"kind":"external","path":str(font)},byteSize=font.stat().st_size,sha256=digest(font))
    path=tmp_path/"project.json";path.write_text(json.dumps(project))
    layout,script,_=build_layout(path)
    assert any(run["kind"]=="ruby" for run in layout["cues"][0]["runs"])
    assert "\\pos(" in script
    for run in layout["cues"][0]["runs"]:
        x,y,w,h=run["bounds"]
        assert x>=96 and x+w<=1920-96 and y>=72 and y+h<=1080-72
    assert r"\kf" not in script
    starts = {cue["lineId"]:cue["startUs"]+300000 for cue in project["cues"]}
    filled, karaoke, _ = build_layout(path, vocal_starts=starts)
    assert r"\kf" in karaoke
    runs = filled["cues"][0]["runs"]
    assert runs[0]["fillCs"][0] == (project["cues"][0]["startUs"]+305000)//10000
    assert runs[-1]["fillCs"][1] == (project["cues"][0]["endUs"]+5000)//10000
    project["style"].update(canvasWidth=220,safeMarginXPx=100)
    path.write_text(json.dumps(project))
    with pytest.raises(EngineError,match="wide"):build_layout(path)


# 成对排版时左行靠左、右行靠右，并在开头倒计时；关掉配对或遇到新段落后规则随之变化。
def test_pair_layout_and_countdown(project,tmp_path):
    font=resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    asset=project["assets"][1];asset.update(location={"kind":"external","path":str(font)},byteSize=font.stat().st_size,sha256=digest(font))
    second=copy.deepcopy(project["lines"][0]); second.update(id="line-next", order=1, surface="次の一行です", readings=[])
    project["lines"].append(second)
    project["cues"][0].update(startUs=4_000_000, endUs=6_000_000)
    project["cues"].append({**copy.deepcopy(project["cues"][0]), "id":"cue-next", "lineId":"line-next", "startUs":8_500_000, "endUs":9_500_000})
    project["style"].update(layout="pair", countdown=True)
    path=tmp_path/"project.json"; path.write_text(json.dumps(project))
    layout, script, _ = build_layout(path)
    left, right = layout["cues"]
    assert left["side"]=="left" and right["side"]=="right"
    assert left["visibleStartUs"]==right["visibleStartUs"]==0
    assert left["visibleEndUs"]==right["visibleEndUs"]==9_500_000
    left_x=min(run["bounds"][0] for run in left["runs"])
    right_x=min(run["bounds"][0] for run in right["runs"])
    left_y=max(run["bounds"][1]+run["bounds"][3] for run in left["runs"])
    right_y=max(run["bounds"][1]+run["bounds"][3] for run in right["runs"])
    assert left_x < 960 < right_x
    assert right_y > left_y + 20
    assert [item["dots"] for item in layout["countdowns"]]==[4]
    assert layout["countdowns"][0]["startUs"]==0
    assert "\\p1" in script
    project["lines"][0]["pairWithNext"]=False
    path.write_text(json.dumps(project))
    solo, _, _ = build_layout(path)
    assert solo["cues"][0]["side"]=="center"
    assert solo["cues"][0]["visibleEndUs"]==6_000_000
    assert solo["cues"][1]["side"]=="center"
    assert solo["cues"][1]["visibleStartUs"]==8_500_000
    project["lines"][1]["paragraphBreakBefore"]=True
    path.write_text(json.dumps(project))
    section, _, _ = build_layout(path)
    assert [item["lineId"] for item in section["countdowns"]]==[project["lines"][0]["id"]]
    assert section["cues"][1]["visibleStartUs"]==8_500_000
    for cue in layout["cues"]:
        for run in cue["runs"]:
            x,y,w,h=run["bounds"]
            assert x>=96 and x+w<=1920-96 and y>=72 and y+h<=1080-72


# 导出要求每句都有时间；资源 ID 重复也必须在校验阶段失败。
def test_missing_time_and_duplicate_ids(project):
    project["cues"] = []
    with pytest.raises(EngineError,match="Every lyric"): validate(project,for_export=True)
    project["assets"][1]["id"] = project["assets"][0]["id"]
    with pytest.raises(EngineError,match="Duplicate"): validate(project)


# 导出失败时不能覆盖原来的任何一个文件，也不能留下半成品。
@pytest.mark.parametrize("filename", ["final.ass", "final.layout.json", "final.mp4"])
def test_failed_export_cannot_clobber_sidecars(project,tmp_path,filename):
    from kana_engine.media import export_video
    path=tmp_path/"project.json";path.write_text(json.dumps(project))
    sidecar=tmp_path/filename;sidecar.write_text("existing file")
    with pytest.raises(EngineError,match="unused"):export_video(path,tmp_path/"final.mp4")
    assert sidecar.read_text()=="existing file"
    assert set(tmp_path.iterdir()) == {path, sidecar}


def test_export_rejects_dangling_output_link(tmp_path):
    from kana_engine.media import export_video
    video = tmp_path/"final.mp4"
    video.symlink_to(tmp_path/"missing.mp4")
    with pytest.raises(EngineError) as error:
        export_video(tmp_path/"project.json", video)
    assert error.value.code == "OUTPUT_EXISTS"
    assert video.is_symlink() and not video.exists()


def test_late_export_conflict_rolls_back_only_new_files(tmp_path):
    from kana_engine.media import _publish_export
    stage = tmp_path/"stage"
    stage.mkdir()
    outputs = [(stage/name, tmp_path/name) for name in ["song.ass", "song.layout.json", "song.mp4"]]
    for staged, _ in outputs:
        staged.write_text("new")
    video = tmp_path/"song.mp4"
    video.write_text("created while encoding")
    with pytest.raises(EngineError) as error:
        _publish_export(outputs)
    assert error.value.code == "OUTPUT_EXISTS"
    assert video.read_text() == "created while encoding"
    assert set(tmp_path.iterdir()) == {stage, video}


def test_publish_error_keeps_external_replacement(tmp_path, monkeypatch):
    from kana_engine import media
    staged = tmp_path/"stage"
    staged.write_text("new")
    ass = tmp_path/"song.ass"
    layout = tmp_path/"song.layout.json"
    video = tmp_path/"song.mp4"
    link = media.os.link

    def fail_last(source, target):
        if target == video:
            ass.unlink()
            ass.write_text("manual replacement")
            raise OSError("disk full")
        link(source, target)

    monkeypatch.setattr(media.os, "link", fail_last)
    with pytest.raises(OSError, match="disk full"):
        media._publish_export([(staged, ass), (staged, layout), (staged, video)])
    assert ass.read_text() == "manual replacement"
    assert not layout.exists() and not video.exists()


# 探测视频时长时，进度回调必须从开始信息走到完成，且比例单调不减。
def test_inspect_reports_progress(tmp_path):
    import subprocess
    from kana_engine.media import inspect_video
    from kana_engine.runtime import executable
    video=tmp_path/"clip.mp4"
    subprocess.run([executable("ffmpeg"),"-v","error","-f","lavfi","-i","color=c=black:s=320x240:d=1","-f","lavfi","-i","sine=f=440:d=1","-shortest","-pix_fmt","yuv420p",str(video)],check=True)
    seen=[]
    timeline,_=inspect_video(video, lambda ratio, message: seen.append((ratio, message)))
    assert timeline["durationUs"]>0
    assert seen[0][1]=="正在读取视频信息"
    assert seen[-1]==(1, "视频时长读取完成")
    assert seen==sorted(seen, key=lambda item: item[0])


# 资源文件内容与记录的哈希不一致时，必须当作已被改动而拒绝。
def test_failed_asset_hash(project,tmp_path):
    file=tmp_path/"input";file.write_bytes(b"changed")
    asset=copy.deepcopy(project["assets"][0]);asset.update(location={"kind":"external","path":str(file)},byteSize=7)
    with pytest.raises(EngineError,match="changed"):resolve_asset(tmp_path/"project.json",asset)


@pytest.mark.parametrize("position", ["top", "middle", "bottom"])
def test_opening_dots_clear_ruby_without_karaoke(project, tmp_path, position):
    font = resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    project["assets"][1].update(location={"kind": "external", "path": str(font)},
                                byteSize=font.stat().st_size, sha256=digest(font))
    project["style"].update(layout="pair", countdown=True, position=position, safeMarginYPx=24)
    project["cues"][0].update(startUs=2_100_000, endUs=5_000_000)
    path = tmp_path/"project.json"
    path.write_text(json.dumps(project))
    layout, script, _ = build_layout(path, vocal_starts={"line-demo": 2_400_000}, karaoke=False)
    dots, = layout["countdowns"]
    assert (dots["startUs"], dots["endUs"], dots["dots"]) == (400_000, 2_400_000, 2)
    runs = layout["cues"][0]["runs"]
    assert dots["y"] >= dots["border"]
    assert dots["y"]+2*dots["radius"]+dots["border"] < min(run["bounds"][1] for run in runs)
    assert all("fillCs" not in run for run in runs)
    assert r"\kf" not in script and r"\p1" in script
    project["cues"][0]["startUs"] = 1_699_999
    path.write_text(json.dumps(project))
    assert not build_layout(path, vocal_starts={"line-demo": 1_999_999})[0]["countdowns"]
    project["style"]["countdown"] = False
    path.write_text(json.dumps(project))
    assert not build_layout(path, vocal_starts={"line-demo": 2_400_000})[0]["countdowns"]


def test_hold_extends_visible_group_only_and_respects_lead_in_and_video_end(project, tmp_path):
    font = resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    project["assets"][1].update(location={"kind":"external","path":str(font)}, byteSize=font.stat().st_size, sha256=digest(font))
    project["style"].update(layout="pair", countdown=False)
    project["cues"][0].update(startUs=1_000_000, endUs=2_000_000)
    for i, (start, end) in enumerate([(2_400_000, 5_000_000), (5_080_000, 9_800_000)], 1):
        identity = f"line-extra-{i}"
        project["lines"].append(dict(project["lines"][0], id=identity, order=i, surface="朝", readings=[], paragraphBreakBefore=False))
        project["cues"].append(dict(project["cues"][0], id=f"cue-extra-{i}", lineId=identity, startUs=start, endUs=end))
    path = tmp_path/"project.json"
    path.write_text(json.dumps(project))
    starts = {c["lineId"]:c["startUs"]+300_000 for c in project["cues"]}
    original, _, _ = build_layout(path, vocal_starts=starts)
    held, script, _ = build_layout(path, vocal_starts=starts, hold_ms=600)
    assert [c["visibleEndUs"] for c in original["cues"]] == [5_000_000, 5_000_000, 9_800_000]
    assert [c["visibleEndUs"] for c in held["cues"]] == [5_080_000, 5_080_000, 10_000_000]
    for old, new in zip(original["cues"], held["cues"], strict=True):
        assert dict(old, visibleEndUs=new["visibleEndUs"]) == new
    delayed, delayed_ass, _ = build_layout(path, vocal_starts=starts, hold_ms=600, fill_lead_ms=-150)
    for cue, shifted, delay in zip(held["cues"], delayed["cues"], [15, 8, 15], strict=True):
        assert cue["visibleEndUs"] == shifted["visibleEndUs"]
        for old, new in zip(cue["runs"], shifted["runs"], strict=True):
            assert new["fillCs"] == [v + delay for v in old["fillCs"]]
    assert "0:00:05.00,0:00:05.08" not in delayed_ass
    assert "0:00:09.95,0:00:10.00" in delayed_ass
    assert "0:00:05.00,0:00:05.08" in script
    assert "0:00:09.80,0:00:10.00" in script
    for invalid in (-1, 1501, True, .5, "100"):
        with pytest.raises(ValueError, match="hold"):
            build_layout(path, hold_ms=invalid)


@pytest.mark.parametrize("mode", ["parentheses", "ruby"])
def test_fill_uses_sung_text_in_both_modes(project, tmp_path, mode):
    font = resource_root() / "resources/fonts/NotoSansCJKjp-Regular.otf"
    project["assets"][1].update(location={"kind": "external", "path": str(font)},
                                byteSize=font.stat().st_size, sha256=digest(font))
    project["style"].update(mode=mode, fontSizePx=144, rubySizePx=67)
    path = tmp_path / "project.json"
    path.write_text(json.dumps(project))
    words = [{"text": "今日は", "startUs": 1000000, "endUs": 1600000},
             {"text": "静かな朝です", "startUs": 2500000, "endUs": 4500000}]
    layout, ass, _ = build_layout(path, vocal_starts={"line-demo": 1000000}, fill_words={"line-demo": words})
    runs = [run for run in layout["cues"][0]["runs"] if run["kind"] == "body"]
    assert [run["fillCs"] for run in runs[:2]] == [[100, 140], [140, 160]]
    assert runs[2]["fillCs"][0] == 250
    assert r"\kf40" in ass


def test_fill_lead_shifts_only_the_sweep_and_preserves_mora_pauses(project, tmp_path):
    font = resource_root() / "resources/fonts/NotoSansCJKjp-Regular.otf"
    project["assets"][1].update(location={"kind": "external", "path": str(font)},
                                byteSize=font.stat().st_size, sha256=digest(font))
    project["style"].update(countdown=False, mode="ruby")
    project["cues"][0]["startUs"] = 900_000
    path = tmp_path / "project.json"
    path.write_text(json.dumps(project))
    starts = {"line-demo": 1_000_000}
    base, _, _ = build_layout(path, vocal_starts=starts)
    early, ass, _ = build_layout(path, vocal_starts=starts, fill_lead_ms=200)
    before, after = base["cues"][0], early["cues"][0]
    assert (after["visibleStartUs"], after["visibleEndUs"]) == (before["visibleStartUs"], before["visibleEndUs"])
    assert all(new["fillCs"] == [t-10 for t in old["fillCs"]]
               for old, new in zip(before["runs"], after["runs"]))
    assert "0:00:00.90" in ass
    words = [{"text": "今日は", "startUs": 1000000, "endUs": 1600000},
             {"text": "静かな朝です", "startUs": 2500000, "endUs": 4500000}]
    layout, _, _ = build_layout(path, vocal_starts=starts, fill_words={"line-demo": words}, fill_lead_ms=50)
    runs = [run for run in layout["cues"][0]["runs"] if run["kind"] == "body"]
    assert [r["fillCs"] for r in runs[:2]] == [[95, 135], [135, 155]]
    assert runs[2]["fillCs"][0] == 245
    delayed, _, _ = build_layout(path, vocal_starts=starts, fill_words={"line-demo": words},
                                  hold_ms=600, fill_lead_ms=-100)
    bodies = [r for r in delayed["cues"][0]["runs"] if r["kind"] == "body"]
    assert bodies[0]["fillCs"] == [110, 150]
    assert bodies[2]["fillCs"][0] == 260
    curves = [[[100, 110, 1], [120, 140, 2]]] + [[] for _ in runs[1:]]
    layout, script, _ = build_layout(path, vocal_starts=starts, fill_lead_ms=100, fill_moras={"line-demo": curves})
    assert layout["cues"][0]["runs"][0]["fillCurve"] == [[90, 100, 1], [110, 130, 2]]
    delayed, _, _ = build_layout(path, vocal_starts=starts, fill_lead_ms=-100, hold_ms=600,
                                  fill_moras={"line-demo": curves})
    assert delayed["cues"][0]["runs"][0]["fillCurve"] == [[110, 120, 1], [130, 150, 2]]
    assert curves[0][0] == [100, 110, 1]
    assert r"\t(200,400," in script
    off, _, _ = build_layout(path, vocal_starts=starts, fill_lead_ms=100, karaoke=False)
    assert all("fillCs" not in run for run in off["cues"][0]["runs"])
    for invalid in (-210, -15, 205, 5, 20.5, "100", True):
        with pytest.raises(ValueError, match="Fill lead"):
            build_layout(path, fill_lead_ms=invalid)


@pytest.mark.parametrize("audio_duration", [0.89, 1.09])
def test_direct_mv_decoding_uses_stem_timeline(tmp_path, audio_duration):
    import subprocess
    from scripts.align_local import decode_audio
    from kana_engine.media import inspect_video, normalized_audio
    from kana_engine.runtime import executable

    video = tmp_path/"clip.mp4"
    subprocess.run([executable("ffmpeg"), "-v", "error", "-f", "lavfi", "-i",
                    "color=c=black:s=320x240:d=1", "-f", "lavfi", "-i",
                    f"sine=f=440:d={audio_duration}", "-pix_fmt", "yuv420p", str(video)], check=True)
    timeline, _ = inspect_video(video)
    stem = tmp_path/"normalized.wav"
    normalized_audio(video, stem, timeline, timeline["audioStreamIndex"])
    assert len(decode_audio(video)) == len(decode_audio(stem)) == 16_000
