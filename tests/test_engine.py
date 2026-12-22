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
    return json.loads((resource_root()/"docs/contracts/examples/project.json").read_text())


def test_invalid_reading_overlap(project):
    project["lines"][0]["readings"][1]["start"] = 1
    with pytest.raises(EngineError, match="Overlapping"): validate(project)


def test_codepoint_and_grapheme_boundary(project):
    line = project["lines"][0]
    line["surface"] = "𠮷野👩‍💻"
    line["readings"] = [dict(line["readings"][0], start=0, end=2, reading="よしの")]
    validate(project)
    line["readings"][0].update(start=2, end=3)
    with pytest.raises(EngineError, match="split-grapheme"): validate(project)


def test_ass_quantization_overlap(project):
    second = copy.deepcopy(project["lines"][0]); second.update(id="line-2", order=1, readings=[])
    project["lines"].append(second)
    project["cues"][0].update(startUs=1000,endUs=2000)
    second_cue=copy.deepcopy(project["cues"][0]); second_cue.update(id="cue-2",lineId="line-2",startUs=3000,endUs=4000)
    project["cues"].append(second_cue)
    with pytest.raises(EngineError, match="quantization"): validate(project,for_export=True)


def test_no_ass_injection():
    assert escaped("{text}") == r"\{text\}"
    with pytest.raises(EngineError): escaped(r"{\pos(0,0)}")
    assert timestamp(360001) == "1:00:00.01"


def test_modes_preserve_original(project):
    line=project["lines"][0]; before=copy.deepcopy(line)
    assert groups(line,"ruby")[0] == ("今日","きょう")
    assert groups(line,"parentheses")[0] == ("今日（きょう）",None)
    assert line==before


def test_symlink_escape(tmp_path):
    outside=tmp_path/"outside"; outside.write_text("x")
    root=tmp_path/"project";root.mkdir();(root/"link").symlink_to(outside)
    asset={"id":"a","location":{"kind":"project-relative","path":"link"},"byteSize":1,"sha256":digest(outside)}
    with pytest.raises(EngineError,match="escapes"):resolve_asset(root/"project.json",asset)


def test_dictionary_uses_kana_not_pronunciation():
    candidates=propose("今日は静かな朝です")
    assert candidates[0]["reading"]=="きょう"
    assert next(r for r in candidates if r["start"]==3)["reading"]=="しず"
    assert not any(r["confirmed"] for r in candidates)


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
    assert [item["lineId"] for item in section["countdowns"]]==[project["lines"][0]["id"], "line-next"]
    assert section["cues"][1]["visibleStartUs"]==6_500_000
    for cue in layout["cues"]:
        for run in cue["runs"]:
            x,y,w,h=run["bounds"]
            assert x>=96 and x+w<=1920-96 and y>=72 and y+h<=1080-72


def test_missing_time_and_duplicate_ids(project):
    project["cues"] = []
    with pytest.raises(EngineError,match="Every lyric"): validate(project,for_export=True)
    project["assets"][1]["id"] = project["assets"][0]["id"]
    with pytest.raises(EngineError,match="Duplicate"): validate(project)


def test_failed_export_cannot_clobber_sidecars(project,tmp_path):
    from kana_engine.media import export_video
    path=tmp_path/"project.json";path.write_text(json.dumps(project))
    sidecar=tmp_path/"final.ass";sidecar.write_text("existing user's subtitle")
    with pytest.raises(EngineError,match="unused"):export_video(path,tmp_path/"final.mp4")
    assert sidecar.read_text()=="existing user's subtitle"
    assert not (tmp_path/"final.mp4").exists()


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


def test_failed_asset_hash(project,tmp_path):
    file=tmp_path/"input";file.write_bytes(b"changed")
    asset=copy.deepcopy(project["assets"][0]);asset.update(location={"kind":"external","path":str(file)},byteSize=7)
    with pytest.raises(EngineError,match="changed"):resolve_asset(tmp_path/"project.json",asset)
