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


def test_failed_asset_hash(project,tmp_path):
    file=tmp_path/"input";file.write_bytes(b"changed")
    asset=copy.deepcopy(project["assets"][0]);asset.update(location={"kind":"external","path":str(file)},byteSize=7)
    with pytest.raises(EngineError,match="changed"):resolve_asset(tmp_path/"project.json",asset)
