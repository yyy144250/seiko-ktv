"""Build an editable project from local OCR; optional review edits are explicit.

命令：`python scripts/import_screen_lyrics.py <video> <ocr.json> <instrumental> <output_dir> [--corrections JSON] [--step SEC] [--bottom-margin N]`

调用方：开发者 / S0 实验流水线。把画面 OCR 结果收成可编辑项目。
Electron 当前生成流程不调用本脚本；它也不在打包 worker 的 allowlist 里。

输入：视频、OCR JSON、伴奏；可选 corrections JSON（按行 id 覆盖正文或读音）。
`--step` 是 OCR 采样间隔（秒），用于把相邻帧收成一句。
输出目录必须尚不存在。写出 `project.json`、`lyrics.txt`、`ocr-candidates.json`、`lyrics.srt`。
时间来自画面出现/消失，不是音频对齐；`userConfirmed` 为 False。

网络：不需要。

注意：agent 看图改过的字或读音仍标记为 draft，不能当成用户已确认。

Python 语法（本文件首次说明）：
- 一行里用分号写多条语句（如多个 `add_argument`）：合法，但可读性较差；此处保持原样不改行为。
- `corrections.get(record["id"], {})`：没有该行的修订时用空 dict，后续 `.get` 都安全。
"""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from kana_engine.media import inspect_video, probe
from kana_engine.project import digest, validate
from kana_engine.readings import propose
from kana_engine.runtime import resource_root
from kana_engine.screen_lyrics import group_frames


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("video",type=Path);parser.add_argument("ocr",type=Path);parser.add_argument("instrumental",type=Path);parser.add_argument("output",type=Path)
    parser.add_argument("--corrections",type=Path)
    parser.add_argument("--step",type=float,default=.5)
    parser.add_argument("--bottom-margin",type=int,default=400)
    args=parser.parse_args()
    args.output.mkdir(parents=True,exist_ok=False)
    records=group_frames(json.loads(args.ocr.read_text()),round(args.step*1e6))
    if not records:
        raise ValueError("No lyric candidates in the selected OCR region")
    corrections=json.loads(args.corrections.read_text()) if args.corrections else {}
    project=json.loads((resource_root()/"docs/contracts/examples/project.json").read_text(encoding="utf-8"))
    timeline,_=inspect_video(args.video)
    project.update(id=f"screen-{uuid4().hex}",name=args.video.stem,media=timeline,assets=[],lines=[],cues=[])
    project["createdAt"]=project["updatedAt"]=datetime.now(timezone.utc).isoformat()
    font=resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    audio_duration=round(float(probe(args.instrumental)["format"]["duration"])*1e6)
    sources=[("video","source-video",args.video,timeline["durationUs"],"user"),("font","font",font,None,"bundled"),("instrumental","instrumental",args.instrumental,audio_duration,"generated"),("ocr-source","lyric-source",args.ocr,None,"generated")]
    if args.corrections:
        sources.append(("review-source","lyric-source",args.corrections,None,"generated"))
    for identity,role,path,duration,origin in sources:
        project["assets"].append({"id":identity,"role":role,"origin":origin,"location":{"kind":"external","path":str(path.resolve())},"sha256":digest(path),"byteSize":path.stat().st_size,"durationUs":duration,"timelineOffsetUs":0,"artifactId":None})
    project["exportPreferences"]["audioAssetId"]="instrumental"
    scale=timeline["displayHeight"]/1080
    project["style"].update(canvasWidth=timeline["displayWidth"],canvasHeight=timeline["displayHeight"],fontAssetId="font",fontSizePx=60*scale,rubySizePx=28*scale,rubyGapPx=8*scale,lineGapPx=18*scale,outlinePx=3*scale,safeMarginXPx=100*scale,safeMarginYPx=args.bottom_margin,maxLines=2)
    for i,record in enumerate(records):
        edit=corrections.get(record["id"],{})
        text=edit.get("surface",record["surface"])
        source={"kind":"file","assetId":"ocr-source","url":None,"providerVersion":"vision-screen-ocr-s0","modifiedByUser":False}
        # Agent visual review is not user confirmation.
        readings=[]
        for j,reading in enumerate(propose(text)):
            readings.append({"id":f"r-{i}-{j}",**{k:reading[k] for k in ("start","end","reading","confirmed","locked")},"source":{"kind":"dictionary","assetId":None,"url":None,"providerVersion":"fugashi-1.5.2-unidic-lite-1.0.8","modifiedByUser":False}})
        for override in edit.get("readings",[]):
            readings=[r for r in readings if r["end"]<=override["start"] or r["start"]>=override["end"]]
            readings.append({"id":f"r-{i}-review-{len(readings)}",**override,"confirmed":False,"locked":False,"source":{"kind":"model","assetId":"review-source","url":None,"providerVersion":"agent-context-review","modifiedByUser":False}})
        text_source={**source,"assetId":"review-source","providerVersion":"agent-visual-review"} if "surface" in edit else source
        project["lines"].append({"id":record["id"],"order":i,"surface":text,"paragraphBreakBefore":False,"source":text_source,"status":"draft","issues":["ocr-agent-reviewed" if edit else "ocr-candidate","readings-needs-review"],"readings":readings})
        project["cues"].append({"id":f"cue-{i}","lineId":record["id"],"startUs":record["startUs"],"endUs":min(record["endUs"],timeline["durationUs"]),"source":source,"confirmed":False,"locked":False,"issues":["screen-timing-not-audio-alignment"],"providerScore":None})
    validate(project,for_export=True)
    (args.output/"project.json").write_text(json.dumps(project,ensure_ascii=False,indent=2))
    (args.output/"lyrics.txt").write_text('\n'.join(l['surface'] for l in project['lines'])+'\n')
    (args.output/"ocr-candidates.json").write_text(json.dumps(records,ensure_ascii=False,indent=2))
    def srt_time(us):
        ms=us//1000;s,ms=divmod(ms,1000);m,s=divmod(s,60);h,m=divmod(m,60)
        return f"{h:02}:{m:02}:{s:02},{ms:03}"
    (args.output/"lyrics.srt").write_text('\n\n'.join(f"{i+1}\n{srt_time(c['startUs'])} --> {srt_time(c['endUs'])}\n{l['surface']}" for i,(c,l) in enumerate(zip(project['cues'],project['lines'])))+'\n')
    print(json.dumps({"lines":len(records),"project":str(args.output/'project.json'),"timeSource":"screen OCR, not audio alignment","userConfirmed":False}))


if __name__=="__main__":main()
