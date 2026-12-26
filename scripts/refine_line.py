"""Generate a local, unapplied timing/reading proposal within a user window.

命令：`python scripts/refine_line.py <request.json>`
打包后：`seiko-worker refine_line.py <request.json>`

调用方：Electron 校对界面（`main.mjs`）在用户为某一句指定时间窗口后，请求局部重对齐。
开发者也可以手工写 request JSON 试验。

输入：request JSON，含 `line`（至少 `id`/`surface`）、`startUs`/`endUs`、`audio`、`model`。
窗口必须落在音频内且长度不超过 60 秒。产物写在 request 文件所在目录。
输出：`window.wav`、`line.json`、`aligned/`（align_local 的产物）、`proposal.json`。
proposal 只是建议，本脚本不改项目、不自动应用。

网络：不需要。内部调用的 `align_local` 以 `download=False` 加载本地模型。

Python 语法（本文件首次说明）：
- 在函数内部 `import align_local`：延迟导入，并在当前进程调用其 `main()`，
  而不是再 spawn 一个 Python。这样打包 worker 与整曲对齐共用同一依赖图，
  取消任务时也落在同一个进程组里。
- 改写 `sys.argv` 是为了让 `align_local.main()` 仍按命令行方式解析参数。
"""
import argparse
import json
from pathlib import Path
from kana_engine.runtime import executable, run
from kana_engine.readings import propose


def refine_groups(data):
    """One model per range, with separate crops between fixed time boundaries."""
    import os
    import align_local
    from kana_engine.asr import load_aligner, resolve_model_path
    from kana_engine.alignment import map_aligned_lines
    from kana_engine.smart_alignment import align_slice

    cache = Path(os.environ.get("KANA_MODEL_DIR", ".local/models")) / "asr"
    model_path = resolve_model_path(data["model"], cache, download=False)
    pcm = align_local.decode_audio(Path(data["audio"]))
    duration = round(len(pcm)/16000*1e6)
    model, _ = load_aligner(model_path)
    cues, previous = [], 0
    for group in data["groups"]:
        lines = group["lines"]
        start, end = group["startUs"], group["endUs"]
        if not lines or not previous <= start < end <= duration+50_000:
            raise ValueError("校准区间越界或重叠")
        segments = align_slice(model, pcm, lines, start, min(end, duration))
        rows = map_aligned_lines(lines, segments, duration)
        for row in rows:
            if not max(start, previous) <= row["startUs"] < row["endUs"] <= end:
                raise ValueError("校准候选越界或重叠，已保留原时间")
            previous = row["endUs"]
        cues.extend(rows)
    return cues


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('request',type=Path)
    args=parser.parse_args()
    data=json.loads(args.request.read_text(encoding="utf-8"))
    if 'groups' in data:
        cues = refine_groups(data)
        (args.request.parent/'proposal.json').write_text(json.dumps(cues, ensure_ascii=False, indent=2), encoding='utf-8')
        return
    line=data['line']; start,end=data['startUs'],data['endUs']
    if not 0 <= start < end or end-start>60_000_000:
        raise ValueError('局部时间窗口需在 60 秒内')
    output=args.request.parent
    audio=output/'window.wav'
    # -ss/-t 按秒裁切；时间戳在 JSON 里是微秒，所以先除以 1e6。
    run([executable('ffmpeg'),'-v','error','-nostdin','-n','-ss',str(start/1e6),'-i',data['audio'],
         '-t',str((end-start)/1e6),'-map','0:a:0','-vn','-ar','16000','-ac','1',str(audio)])
    lyric=output/'line.json';lyric.write_text(json.dumps([{'id':line['id'],'surface':line['surface']}],ensure_ascii=False), encoding="utf-8")
    # Shared script runs in this process so the packaged worker uses the same
    # dependency graph and cancellation process group as full-song alignment.
    import sys
    import align_local
    sys.argv=['align_local.py',str(audio),str(lyric),str(output/'aligned'),'--model',data['model']]
    align_local.main()
    candidates=json.loads((output/'aligned/candidates.json').read_text(encoding="utf-8"))
    if len(candidates)!=1:raise ValueError('模型未返回完整句子')
    cue=candidates[0]
    if not 0<=cue['startUs']<cue['endUs']<=end-start:raise ValueError('局部对齐返回无效时间')
    # 对齐结果相对 window.wav；加回 start 才回到整曲时间轴。
    words=[{**word,'startUs':word['startUs']+start,'endUs':word['endUs']+start} for word in cue.get('words') or []]
    proposal={'id':line['id'],'surface':line['surface'],'startUs':cue['startUs']+start,'endUs':cue['endUs']+start,
              'readings':propose(line['surface']),'issues':cue.get('issues',[]),'window':{'startUs':start,'endUs':end}}
    if words: proposal['words']=words
    (output/'proposal.json').write_text(json.dumps(proposal,ensure_ascii=False,indent=2), encoding="utf-8")


if __name__=='__main__':main()
