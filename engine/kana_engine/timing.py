"""Derive subtitle display times without modifying the acoustic alignment.

在不改动声学对齐结果的前提下，推导字幕的显示时间。默认让字幕比开唱早
出现一段时间（lead-in），但不会侵入上一句的结束时间。

Electron 通过 `python-runner.mjs` 启动 `scripts/export_review.py`。该脚本
读取审阅稿的 `leadInMs`，调用 `display_ranges`，把返回的显示起点写入工程
Cue 的 `startUs`。声学上的开唱时间仍单独传给 `build_layout` 的
`vocal_starts`，供卡拉 OK 填色和倒计时使用。

给 Go/Node 读者的概念：
- `type(lead_in_ms) is not int`：用 `is` 比较类型身份。这里拒绝 `bool`，
  因为在 Python 里 `bool` 是 `int` 的子类，`True == 1`。
- 时间单位：输入输出的 `startUs` / `endUs` 是微秒；ASS 量化用厘秒，
  换算为 `(us + 5000) // 10000`。
"""
DEFAULT_LEAD_IN_MS = 300


def display_ranges(lines, lead_in_ms=DEFAULT_LEAD_IN_MS):
    """为每句计算可提前显示的起点，结束时间保持声学结束不变。

    输入：
    - lines：按时间顺序的列表，每项含整数 `startUs` / `endUs`（微秒），
      表示声学对齐区间。
    - lead_in_ms：希望提前显示的毫秒数，默认 300，允许 0~1500 的整数。
    输出：列表，每项 `{"startUs", "endUs", "limited"}`。
    - startUs：实际显示起点（微秒），可能晚于理想 lead-in。
    - endUs：与输入相同的声学结束（微秒）。
    - limited：若显示起点被上一句或量化边界挡住、未能达到理想提前量，则为
      `True`。
    失败：lead-in 非法、声学区间非法、声学时间重叠、或显示窗口被挤空时抛
    `ValueError`。lead-in 不能用来修复错误的对齐。
    """
    if type(lead_in_ms) is not int or not 0 <= lead_in_ms <= 1500:
        raise ValueError('Subtitle lead-in must be an integer from 0 to 1500 ms')
    previous_end = previous_ass_end = 0
    result = []
    for line in lines:
        start, end = line['startUs'], line['endUs']
        if type(start) is not int or type(end) is not int or not 0 <= start < end:
            raise ValueError('Invalid acoustic time range; lead-in cannot repair alignment')
        # 理想显示起点：开唱前 lead_in_ms 毫秒，且不早于 0。
        desired = max(0, start - lead_in_ms * 1000)
        if start < previous_end or (start + 5000) // 10000 < previous_ass_end:
            raise ValueError('Acoustic times overlap; lead-in cannot repair alignment')
        # 实际起点取：不超过开唱，且不早于理想值、上一句声学结束、上一句
        # ASS 量化结束（厘秒 * 10000）。这样微秒和厘秒两套边界都不会重叠。
        shown = min(start, max(desired, previous_end, previous_ass_end * 10000))
        if shown >= end:
            raise ValueError('Subtitle display range collides with the previous cue')
        ass_start = (shown + 5000) // 10000
        previous_end = max(previous_end, end)
        previous_ass_end = max(previous_ass_end, ass_start + 1, (end + 5000) // 10000)
        result.append({'startUs': shown, 'endUs': end, 'limited': shown > desired})
    return result
