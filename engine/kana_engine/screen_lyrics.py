"""Convert sampled local OCR into traceable, unconfirmed lyric candidates.

把按时间采样的本地 OCR 结果收成可追溯、未确认的歌词候选。

Electron 当前主路径不直接跑屏幕 OCR。`scripts/import_screen_lyrics.py`
读取 OCR JSON 后调用 `group_frames`，再生成可编辑工程。测试见
`tests/test_screen_lyrics.py`。

给 Go/Node 读者的概念：
- `collections.Counter`：计数器，`most_common(1)` 取出出现次数最多的文本。
- `difflib.SequenceMatcher(None, a, b).ratio()`：两段文本的相似度，范围
  0~1。
- 时间单位：`timeUs` / `startUs` / `endUs` / `sampleStepUs` 都是微秒。
  默认采样步长 500_000 µs = 0.5 秒。
"""
import re
from collections import Counter
from difflib import SequenceMatcher


def group_frames(frames, sample_step_us=500000, similarity=0.58):
    """把按时间排序的 OCR 帧合并成歌词候选行。

    输入：
    - frames：列表，每项含 `timeUs`（微秒）和 `hits`（每条含 `x` 与
      `text`）。必须按时间非递减。
    - sample_step_us：采样间隔，微秒，默认 500000。必须为正。
    - similarity：与当前组代表文本的最低相似度，默认 0.58。
    输出：候选列表。每项含 `id`、`surface`、`startUs`、`endUs`（微秒）、
    `source: "screen-ocr"`、`confirmed: False`、一致率、变体计数和
    issues。开始时间取该组最早出现的帧；结束时间取
    `lastSeenUs + sample_step_us`，但不超过下一组的开始，避免四舍五入后
    Cue 重叠。过短文本（去空白后少于 5 字）视为 ROI 噪声并丢弃。
    失败：采样步长非正，或帧时间倒序时抛 `ValueError`。
    """
    if sample_step_us <= 0: raise ValueError("sample step must be positive")
    groups=[]
    previous_time=-1
    for frame in frames:
        time=frame["timeUs"]
        if time < previous_time: raise ValueError("OCR frames must be chronological")
        previous_time=time
        hits=sorted(frame["hits"],key=lambda hit:hit["x"])
        text=re.sub(r"\s+","", "".join(hit["text"] for hit in hits))
        if len(text)<5: continue  # S0 ROI noise rule, exposed as limitation.
        # 若与上一组间隔不超过 3 个采样步长，且文本足够相似，则并入该组。
        match = groups and time-groups[-1]["lastSeenUs"] <= sample_step_us*3
        if match:
            current=Counter(groups[-1]["samples"]).most_common(1)[0][0]
            match=SequenceMatcher(None,text,current).ratio()>=similarity
        if match:
            groups[-1]["lastSeenUs"]=time;groups[-1]["samples"].append(text)
        else:
            groups.append({"firstSeenUs":time,"lastSeenUs":time,"samples":[text]})
    result=[]
    for i, group in enumerate(groups):
        counts=Counter(group["samples"])
        text,count=counts.most_common(1)[0]
        # Earliest observed frame is the start; end capped at next observed
        # start so rounded frame timestamps never create overlapping Cues.
        # 结束时间不超过下一组首次出现，避免取整后的帧时间造成 Cue 重叠。
        end=group["lastSeenUs"]+sample_step_us
        if i+1<len(groups):end=min(end,groups[i+1]["firstSeenUs"])
        if end<=group["firstSeenUs"]:continue
        result.append({"id":f"screen-{i}","surface":text,"startUs":group["firstSeenUs"],"endUs":end,
            "source":"screen-ocr","confirmed":False,"sampleStepUs":sample_step_us,
            "agreement":count/len(group["samples"]),"variants":[{"text":t,"count":n} for t,n in counts.most_common()],
            "issues":["screen-timing-not-audio-alignment","ocr-needs-review"]})
    return result
