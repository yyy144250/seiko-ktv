"""把已校验工程排成字幕布局，并生成对应的 ASS 脚本。

Electron 通过 `python-runner.mjs` 启动 `scripts/export_review.py`：先
`build_layout` 确认能排下，再 `export_video`。`kana_engine.cli` 的
`layout` / `export` 子命令以及 `kana_engine.media.export_video` 也会调用
本模块。

给 Go/Node 读者的概念：
- `with AssRenderer(...) as renderer:`：with-block 进入时构造渲染器，离开
  时调用 `close()` 释放 libass，即使中途抛异常也会执行。
- `lambda row, width=s["canvasWidth"], gap=gap: ...`：闭包。默认参数在
  定义时绑定当前值，避免循环里所有 lambda 都读到最后一次的变量。
- `next(windows)`：从迭代器取出下一个填色窗口；`fill_windows` 返回的是
  迭代器而不是列表。
- 工程时间是微秒（µs）；写入 ASS 前会量化成厘秒（cs，1 cs = 10 ms）。
"""

import json
import unicodedata
from pathlib import Path

import regex

from .ass import AssRenderer, circle_path, drawing, event, header
from .errors import EngineError
from .project import quantized_range, resolve_asset, validate


# 日文禁则：这些字符不能出现在行首（句读、闭括号、小假名、长音等）。
NO_START = set("、。，．？！：；）］｝〉》」』】〕ぁぃぅぇぉっゃゅょァィゥェォッャュョー々")
# 这些开括号不能留在行尾。
NO_END = set("（［｛〈《「『【〔")
COUNTDOWN_DOTS = 4
COUNTDOWN_MIN_GAP_US = 2_000_000
COUNTDOWN_DOT_US = 1_000_000
COUNTDOWN_SECTION_GAP_US = 4_000_000
SUNG_COLOR = "#FFD950FF"


def groups(line, mode):
    """把一行歌词切成排版单元：有读音的区间合成一组，其余按 grapheme。

    输入：
    - line：工程中的一行，含 `surface` 和 `readings`。
    - mode：`"parentheses"` 时把读音写成 `漢字（かんじ）` 并入正文；
      其它值（通常是 ruby）则正文与读音分开。
    输出：列表，元素为 `(base_text, reading_or_None)`。换行符会作为单独
    单元出现，供 `wrap_units` 强制断行。
    失败：本函数假定 readings 已通过 `validate`；非法区间不在这里检查。
    """
    by_start = {r["start"]: r for r in line["readings"]}
    text, position, result = line["surface"], 0, []
    while position < len(text):
        reading = by_start.get(position)
        if reading:
            base = text[position:reading["end"]]
            result.append((base + f"（{reading['reading']}）", None) if mode == "parentheses" else (base, reading["reading"]))
            position = reading["end"]
        else:
            grapheme = regex.match(r"\X", text[position:]).group()
            result.append((grapheme, None)); position += len(grapheme)
    return result


def fill_windows(start, end, count):
    """Estimate equal time for each grapheme or ruby group, in ASS centiseconds.

    把 [start, end) 均分成 count 段，作为每个 grapheme / ruby 组的卡拉 OK
    填色窗口。时间为 ASS 厘秒。

    输入：
    - start / end：开唱与句末，单位厘秒。
    - count：单元个数，须为正。
    输出：迭代器，依次给出 `(onset, finish)` 厘秒对。用整数除法，最后一段
    吃掉余数，因此各段长度最多差 1 厘秒。
    失败：count 为 0 时会在调用方 `sum(map(len, item["rows"]))` 处出问题；
    本函数不单独校验。
    """
    points = [start + (end-start)*i//count for i in range(count+1)]
    return iter(zip(points, points[1:]))


def _canonical(text):
    """去掉空白后的 NFC 文本，用来把对齐词拼回歌词组。"""
    return "".join(unicodedata.normalize("NFC", text or "").split())


def fill_windows_from_words(start, end, group_texts, words):
    """用对齐词时间给每个排版组分配填色窗口。对不上时返回 None，调用方退回均分。

    输入：start/end 为句级厘秒；group_texts 为各组正文；words 含 text/startUs/endUs。
    输出：与 group_texts 等长的 `(onset, finish)` 厘秒列表，或 None。
    """
    if not group_texts or not words:
        return None
    windows, index, consumed = [], 0, ""
    for group in group_texts:
        need = _canonical(group)
        if not need:
            windows.append((start, start))
            continue
        text, word_start, word_end = "", None, None
        while index < len(words) and len(_canonical(text)) < len(need):
            word = words[index]
            index += 1
            if not isinstance(word.get("startUs"), int) or not isinstance(word.get("endUs"), int):
                return None
            if word_start is None:
                word_start = word["startUs"]
            word_end = word["endUs"]
            text += word.get("text") or ""
        if _canonical(text) != need or word_start is None or word_end is None:
            return None
        consumed += need
        onset = max(start, (word_start + 5000) // 10000)
        finish = min(end, max(onset + 1, (word_end + 5000) // 10000))
        windows.append((onset, finish))
    leftover = _canonical("".join((word.get("text") or "") for word in words[index:]))
    if leftover or consumed != _canonical("".join(group_texts)):
        return None
    return windows


def row_width(items, gap):
    """计算一行排版单元的总宽度（像素），含单元间距。

    输入：items 为带 `width` 的单元列表；gap 为单元间距像素。
    输出：宽度浮点数。空行宽度为 0。
    失败：无。
    """
    return sum(i["width"] for i in items) + max(0, len(items)-1)*gap


def wrap_units(units, available, gap):
    """按可用宽度把单元折成多行，并遵守日文禁则。

    输入：
    - units：单元 dict 列表；`None` 表示歌词中的显式换行。
    - available：一行可用宽度（像素）。
    - gap：单元间距（像素）。
    输出：行列表，每行是单元 dict 的列表。
    失败：无法在不违反禁则的情况下折行，或禁则组本身超宽时抛
    `EngineError("LAYOUT_OVERFLOW", ...)`。
    """
    rows, row = [], []
    for unit in units:
        if unit is None:
            if row: rows.append(row); row = []
            continue
        if row and row_width(row + [unit], gap) > available:
            carry = []
            # 若新行将以禁则行首字符开始，或当前行以开括号结束，就把末尾
            # 单元挪到下一行，直到边界合法或当前行被掏空。
            while row and (unit["text"][0] in NO_START or row[-1]["text"][-1] in NO_END):
                carry.insert(0, row.pop())
                if carry[0]["text"][0] not in NO_START and (not row or row[-1]["text"][-1] not in NO_END): break
            if not row:
                raise EngineError("LAYOUT_OVERFLOW", "Cannot wrap without violating punctuation boundaries")
            rows.append(row); row = carry
        row.append(unit)
        if row_width(row, gap) > available:
            raise EngineError("LAYOUT_OVERFLOW", "Cannot fit punctuation group")
    if row: rows.append(row)
    return rows


def measure_rows(rows, style):
    """根据 libass 墨迹盒计算每行正文/ruby 的高度和垂直原点。

    输入：rows 为已测量单元的行；style 含 `rubyGapPx` / `lineGapPx`。
    输出：`(sizes, total_h)`。sizes 每项为
    `(base_h, ruby_h, base_top, ruby_top)`，单位像素；total_h 为整块高度。
    失败：无。空 ruby 时 ruby 高度为 0。
    """
    sizes = []
    for row in rows:
        base_top = min(u["base"][1] for u in row)
        base_h = max(u["base"][1]+u["base"][3] for u in row)-base_top
        ruby_top = min((u["ruby"][1] for u in row if u["ruby"]), default=0)
        ruby_h = max((u["ruby"][1]+u["ruby"][3] for u in row if u["ruby"]), default=0)-ruby_top
        sizes.append((base_h, ruby_h, base_top, ruby_top))
    total_h = sum(b + r + (style["rubyGapPx"] if r else 0) for b, r, _, _ in sizes) + max(0, len(rows)-1)*style["lineGapPx"]
    return sizes, total_h


def place_rows(rows, sizes, style, gap, x_for_row, y, windows, visible_start, visible_end, line_end):
    """把各行单元放到画布坐标，并生成对应的 ASS Dialogue 事件。

    输入：
    - rows / sizes：折行结果与 `measure_rows` 的尺寸。
    - style：字体、颜色、间距。
    - gap：单元间距像素。
    - x_for_row：函数，输入一行，返回该行左边缘 x。
    - y：本块顶部 y。
    - windows：`fill_windows` 迭代器，或 `None`（静态字幕）。
    - visible_start / visible_end / line_end：均为 ASS 厘秒。visible_* 是
      含 lead-in / 成对显示的可见窗口；line_end 是本句 Cue 量化后的结束。
    输出：`(runs, script)`。runs 写入 layout.json；script 为 ASS 事件文本。
    卡拉 OK 时 run 可带 `fillCs: [onset, finish]`（厘秒）。
    失败：无。测量失败已在更早阶段抛出。
    """
    runs, script = [], ""
    for row, (base_h, ruby_h, base_top, ruby_top) in zip(rows, sizes):
        x = x_for_row(row)
        for unit in row:
            # 无 windows 时整句静态显示；有 windows 时按单元依次取填色区间。
            onset, finish = next(windows) if windows else (line_end, line_end)
            for kind, text, metrics, size, origin_y, tint in [
                ("body", unit["text"], unit["base"], style["fontSizePx"], y + ruby_h + (style["rubyGapPx"] if ruby_h else 0)-base_top, style["textColor"]),
                ("ruby", unit["reading"], unit["ruby"], style["rubySizePx"], y-ruby_top, style["rubyColor"]),
            ]:
                if not text: continue
                dx, dy, width, height = metrics
                left = x + (unit["width"] - width)/2
                # measure() 返回相对 \\pos 的墨迹偏移；ASS 的 pos 要减去 dx，
                # 这样墨迹左缘才落在排版算出的 left。
                run = {"kind": kind, "text": text, "x": left - dx, "y": origin_y, "size": size, "bounds": [left, origin_y+dy, width, height]}
                runs.append(run)
                if windows is None:
                    script += event(text, run["x"], run["y"], size, visible_start, visible_end, tint)
                else:
                    # 卡拉 OK 填色窗口：
                    # 1) visible_start → onset：未唱，用正文/ruby 原色；
                    # 2) onset → line_end：\\kf 从原色扫到已唱色，时长为
                    #    max(1, finish-onset) 厘秒；
                    # 3) line_end → visible_end：整段保持已唱色 SUNG_COLOR。
                    if onset > visible_start:
                        script += event(text, run["x"], run["y"], size, visible_start, onset, tint)
                    if onset < line_end:
                        run["fillCs"] = [onset, finish]
                        script += event(text, run["x"], run["y"], size, onset, line_end, tint, max(1, finish-onset))
                    if line_end < visible_end:
                        script += event(text, run["x"], run["y"], size, line_end, visible_end, SUNG_COLOR)
            x += unit["width"] + gap
        y += base_h + ruby_h + (style["rubyGapPx"] if ruby_h else 0) + style["lineGapPx"]
    return runs, script


def line_gap_us(previous_end_us, vocal_start_us):
    """上一句结束到本句开唱的间隙，单位微秒。

    输入：previous_end_us、vocal_start_us，均为微秒。
    输出：差值（可为负，若时间重叠）。
    失败：无。
    """
    return vocal_start_us - previous_end_us


def starts_section(index, line, previous_end_us, vocal_start_us):
    """判断本句是否开启新段落，从而打断 pair 布局并允许倒计时。

    输入：
    - index：歌词 `order`。第一句（<=0）不算新段落起点。
    - line：含可选 `paragraphBreakBefore`。
    - previous_end_us / vocal_start_us：微秒。
    输出：显式段落标记，或间隙 ≥ `COUNTDOWN_SECTION_GAP_US`（4 秒）时为真。
    失败：无。
    """
    if index <= 0:
        return False
    return bool(line.get("paragraphBreakBefore")) or line_gap_us(previous_end_us, vocal_start_us) >= COUNTDOWN_SECTION_GAP_US


def countdown_plan(index, line, previous_end_us, vocal_start_us):
    """决定本句开唱前是否显示倒计时圆点，以及显示几颗。

    输入：同 `starts_section`，时间单位微秒。
    输出：`None` 表示不显示；否则
    `{"startUs", "endUs", "dots"}`，时间为微秒。间隙至少 2 秒；非第一句
    还必须是段落起点。点数为 `min(4, gap // 1秒)`。
    失败：无。
    """
    gap = line_gap_us(previous_end_us, vocal_start_us)
    if gap < COUNTDOWN_MIN_GAP_US:
        return None
    if index > 0 and not starts_section(index, line, previous_end_us, vocal_start_us):
        return None
    dots = min(COUNTDOWN_DOTS, gap // COUNTDOWN_DOT_US)
    if dots < 1:
        return None
    return {"startUs": vocal_start_us - dots * COUNTDOWN_DOT_US, "endUs": vocal_start_us, "dots": int(dots)}


def append_countdown(script, plan, x, y, radius, gap, style):
    """把倒计时圆点画进 ASS：剩余点数随时间减少。

    输入：
    - script：已有 ASS 文本。
    - plan：`countdown_plan` 的返回值，时间为微秒。
    - x / y：第一颗圆点左上角，像素。
    - radius / gap：圆点半径与间距，像素。
    - style：取 `textColor` / `outlineColor` / `outlinePx`。
    输出：追加了 drawing 事件的 ASS 文本。时间先量化成厘秒。
    失败：无。某段 `t1 <= t0` 时跳过该段。
    """
    start = (plan["startUs"] + 5000) // 10000
    end = max(start + 1, (plan["endUs"] + 5000) // 10000)
    span = end - start
    dots = plan["dots"]
    path = circle_path(radius)
    # 例如 4 点：先同时亮 4 颗，再 3、2、1。每段时长约为 span/dots 厘秒。
    for remaining in range(dots, 0, -1):
        t0 = start + (dots - remaining) * span // dots
        t1 = end if remaining == 1 else start + (dots - remaining + 1) * span // dots
        if t1 <= t0:
            continue
        for index in range(remaining):
            left = x + index * (radius * 2 + gap)
            script += drawing(path, left, y, t0, t1, style["textColor"], style["outlineColor"], max(1.5, style["outlinePx"]))
    return script


def _block_y(style, total_h):
    """按 style.position 计算字幕块顶部 y。缺省贴底。"""
    position = style.get("position", "bottom")
    if position == "top":
        return style["safeMarginYPx"]
    if position == "middle":
        return max(style["safeMarginYPx"], (style["canvasHeight"] - total_h) / 2)
    return style["canvasHeight"] - style["safeMarginYPx"] - total_h


def build_layout(project_path, *, vocal_starts=None, fill_words=None, overlays=None):
    """校验工程、测量字形、排版，并生成 layout 字典与 ASS 脚本。

    输入：
    - project_path：工程 JSON 路径。
    - vocal_starts：可选，`lineId -> 开唱微秒`。传入后按卡拉 OK 填色，
      并用开唱时间计算倒计时；不传则用 Cue 的 `startUs`，字幕静态显示。
    - fill_words：可选，`lineId -> [{text,startUs,endUs}]`。能映射到排版组时
      用声学词时间填色，否则退回均分。
    - overlays：可选，`lineId -> {romaji, translation, chorus}`，画在主字幕旁。
    输出：三元组 `(layout, script, font)`。
    - layout：含画布尺寸、每句 runs（像素坐标）、countdowns。Cue 时间仍为
      微秒；runs 里的 `fillCs` 为厘秒。
    - script：完整 ASS 文本。
    - font：字体文件 `pathlib.Path`。
    失败：校验失败、字体不是捆绑的 Noto Sans CJK JP、布局模式非法、
    单组过宽、超过 `maxLines`、超出安全区、成对窗口为空时抛 `EngineError`。
    """
    project_path = Path(project_path)
    project = validate(json.loads(project_path.read_text(encoding="utf-8")), for_export=True)
    s = project["style"]
    font = resolve_asset(project_path, next(a for a in project["assets"] if a["id"] == s["fontAssetId"]))
    # First spike locks one known font. Additional font families need metadata support.
    # S0 锁定捆绑字体的 SHA-256，避免测量结果与烧录字形不一致。
    if next(a["sha256"] for a in project["assets"] if a["id"] == s["fontAssetId"]) != "68a3fc98800b2a27b371f2fb79991daf3633bd89309d4ffaa6946fd587f375b5":
        raise EngineError("FONT_UNSUPPORTED", "S0 requires the bundled Noto Sans CJK JP font")
    family = "Noto Sans CJK JP"
    lines = {line["id"]: line for line in project["lines"]}
    layout_mode = s.get("layout", "single")
    if layout_mode not in ("single", "pair"):
        raise EngineError("INPUT_INVALID", "Subtitle layout must be single or pair")
    output = {"layoutVersion": 2, "mode": s["mode"], "layout": layout_mode, "countdown": bool(s.get("countdown", False)),
              "width": s["canvasWidth"], "height": s["canvasHeight"], "fontSha256": next(a["sha256"] for a in project["assets"] if a["id"] == s["fontAssetId"]), "cues": [], "countdowns": []}
    script = header(s["canvasWidth"], s["canvasHeight"], family, s["fontSizePx"], s["outlinePx"], s["textColor"], s["outlineColor"])
    with AssRenderer(font, family) as renderer:
        gap = max(2, s["fontSizePx"] * 0.04)
        column_gap = max(32, s["fontSizePx"] * 0.85)
        pair_drop = s["fontSizePx"] * 0.72
        full_available = s["canvasWidth"] - 2 * s["safeMarginXPx"]
        # Pair lines sit on different rows, so each line may use the full safe width.
        # pair 模式左右句不在同一行，因此每句都可以用满安全宽度。
        available = full_available
        if available <= 0:
            raise EngineError("LAYOUT_OVERFLOW", "Subtitle margins leave no usable canvas")
        prepared = []
        for cue in sorted(project["cues"], key=lambda c: c["startUs"]):
            units = []
            for base, ruby in groups(lines[cue["lineId"]], s["mode"]):
                if base == "\n":
                    units.append(None); continue
                # libass 测量：返回 (dx, dy, width, height)，含描边墨迹。
                base_metrics = renderer.measure(base, s["fontSizePx"], s["outlinePx"])
                ruby_metrics = renderer.measure(ruby, s["rubySizePx"], s["outlinePx"]) if ruby else None
                width = max(base_metrics[2], ruby_metrics[2] if ruby_metrics else 0)
                if width > available:
                    raise EngineError("LAYOUT_OVERFLOW", f"Reading group too wide: {base}")
                units.append({"text": base, "reading": ruby, "base": base_metrics, "ruby": ruby_metrics, "width": width})
            rows = wrap_units(units, available, gap)
            if len(rows) > s["maxLines"]:
                raise EngineError("LAYOUT_OVERFLOW", "Too many visual subtitle lines; split the lyric or reduce font size")
            sizes, total_h = measure_rows(rows, s)
            prepared.append({"cue": cue, "line": lines[cue["lineId"]], "rows": rows, "sizes": sizes, "total_h": total_h,
                             "width": max(row_width(row, gap) for row in rows)})

        placed = []
        if layout_mode == "single":
            for item in prepared:
                y = _block_y(s, item["total_h"])
                if y < s["safeMarginYPx"] * 0.35 or y + item["total_h"] > s["canvasHeight"] - s["safeMarginYPx"] * 0.35:
                    raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
                item.update(x=None, y=y, side="center", visible_start=item["cue"]["startUs"], visible_end=item["cue"]["endUs"])
                placed.append(item)
        else:
            # pair 布局：默认相邻两句成对。左句靠左、位置偏上；右句靠右、贴底。
            # 若下一句开启新段落，或 pairWithNext 为 False，则本句单独居中。
            index = 0
            while index < len(prepared):
                left = prepared[index]
                next_line = prepared[index + 1]["line"] if index + 1 < len(prepared) else None
                next_vocal = None
                if next_line is not None:
                    next_cue = prepared[index + 1]["cue"]
                    next_vocal = vocal_starts[next_cue["lineId"]] if vocal_starts is not None else next_cue["startUs"]
                next_breaks = next_line is not None and starts_section(index + 1, next_line, left["cue"]["endUs"], next_vocal)
                paired = index + 1 < len(prepared) and left["line"].get("pairWithNext", True) is not False and not next_breaks
                right = prepared[index + 1] if paired else None
                group_end = index + 2 if right else index + 1
                visible_start = left["cue"]["startUs"]
                visible_end = (right or left)["cue"]["endUs"]
                # 成对窗口不能侵入下一组的开始，否则两组字幕会叠在一起。
                if group_end < len(prepared):
                    visible_end = min(visible_end, prepared[group_end]["cue"]["startUs"])
                if visible_end <= visible_start:
                    raise EngineError("LAYOUT_OVERFLOW", "Paired subtitle window is empty")
                if not right:
                    y = _block_y(s, left["total_h"])
                    if y < s["safeMarginYPx"] * 0.35 or y + left["total_h"] > s["canvasHeight"] - s["safeMarginYPx"] * 0.35:
                        raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
                    left.update(x=None, y=y, side="center", visible_start=visible_start, visible_end=visible_end)
                    placed.append(left)
                else:
                    drop = max(pair_drop, right["total_h"] + max(28, s["fontSizePx"] * 0.55))
                    pair_h = max(left["total_h"], drop + right["total_h"])
                    left_y = _block_y(s, pair_h)
                    right_y = left_y + drop
                    right_bottom = right_y + right["total_h"]
                    if left_y < s["safeMarginYPx"] * 0.35 or right_bottom > s["canvasHeight"] - s["safeMarginYPx"] * 0.35:
                        raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
                    right_x = s["canvasWidth"] - s["safeMarginXPx"] - right["width"]
                    if right_x < s["safeMarginXPx"]:
                        raise EngineError("LAYOUT_OVERFLOW", "Right subtitle exceeds the safe area")
                    left.update(x=s["safeMarginXPx"], y=left_y, side="left", visible_start=visible_start, visible_end=visible_end)
                    right.update(x=right_x, y=right_y, side="right", visible_start=visible_start, visible_end=visible_end)
                    placed.extend((left, right))
                index = group_end

        previous_end_us = 0
        radius = max(8, s["fontSizePx"] * 0.16)
        dot_gap = max(6, s["fontSizePx"] * 0.14)
        line_order = {line["id"]: line["order"] for line in project["lines"]}
        vocal_end_by_index = {}
        for item in prepared:
            vocal_end_by_index[line_order[item["cue"]["lineId"]]] = item["cue"]["endUs"]
        # Lyrics must already be on screen while the count-in dots are showing.
        # 倒计时期间歌词必须已经在屏幕上，因此 appear 取 Cue 开始与倒计时
        # 开始的较早者。
        appear_by_index = {}
        previous_vocal_end = 0
        for item in prepared:
            index = line_order[item["cue"]["lineId"]]
            vocal_us = vocal_starts[item["cue"]["lineId"]] if vocal_starts is not None else item["cue"]["startUs"]
            plan = countdown_plan(index, item["line"], previous_vocal_end, vocal_us) if s.get("countdown") else None
            appear_by_index[index] = min(item["cue"]["startUs"], plan["startUs"]) if plan else item["cue"]["startUs"]
            previous_vocal_end = max(previous_vocal_end, item["cue"]["endUs"])
        windows = []
        for item in placed:
            if not windows or windows[-1][0]["visible_start"] != item["visible_start"] or windows[-1][0]["visible_end"] != item["visible_end"]:
                windows.append([item])
            else:
                windows[-1].append(item)
        for group_index, window in enumerate(windows):
            appear = min(appear_by_index[line_order[item["cue"]["lineId"]]] for item in window)
            next_appear = None
            if group_index + 1 < len(windows):
                next_appear = min(appear_by_index[line_order[item["cue"]["lineId"]]] for item in windows[group_index + 1])
            for item in window:
                item["visible_start"] = min(item["visible_start"], appear)
                if next_appear is not None:
                    item["visible_end"] = min(item["visible_end"], next_appear)
        previous_end_us = 0
        for item in placed:
            cue = item["cue"]
            start, end = quantized_range(cue)
            visible_start = (item["visible_start"] + 5000) // 10000
            visible_end = max(visible_start + 1, (item["visible_end"] + 5000) // 10000)
            windows = None
            if vocal_starts is not None:
                # 填色从开唱厘秒开始，且不得早于 Cue 量化起点；若开唱已不早于
                # 句末，则退回静态显示。有词时间时优先按词窗口填色。
                vocal = max(start, (vocal_starts[cue["lineId"]] + 5000)//10000)
                if vocal < end:
                    group_texts = [unit["text"] for row in item["rows"] for unit in row]
                    mapped = fill_windows_from_words(vocal, end, group_texts, (fill_words or {}).get(cue["lineId"]))
                    windows = iter(mapped) if mapped else fill_windows(vocal, end, len(group_texts))
            if item["side"] == "center":
                x_for_row = lambda row, width=s["canvasWidth"], gap=gap: (width - row_width(row, gap))/2
            else:
                origin = item["x"]
                x_for_row = lambda row, origin=origin: origin
            runs, chunk = place_rows(item["rows"], item["sizes"], s, gap, x_for_row, item["y"], windows, visible_start, visible_end, end)
            script += chunk
            extra = (overlays or {}).get(cue["lineId"]) or {}
            overlay_y = item["y"] + item["total_h"] + max(8, s["rubySizePx"] * 0.35)
            overlay_size = max(18, s["rubySizePx"] * 0.85)
            for kind in ("chorus", "romaji", "translation"):
                text = (extra.get(kind) or "").strip()
                if not text:
                    continue
                metrics = renderer.measure(text, overlay_size, s["outlinePx"])
                width = metrics[2]
                if item["side"] == "center":
                    left = (s["canvasWidth"] - width) / 2
                elif item["side"] == "right":
                    left = s["canvasWidth"] - s["safeMarginXPx"] - width
                else:
                    left = item["x"] if item["x"] is not None else s["safeMarginXPx"]
                run = {"kind": kind, "text": text, "x": left - metrics[0], "y": overlay_y, "size": overlay_size,
                       "bounds": [left, overlay_y + metrics[1], width, metrics[3]]}
                runs.append(run)
                script += event(text, run["x"], run["y"], overlay_size, visible_start, visible_end, s["textColor"])
                overlay_y += metrics[3] + max(4, overlay_size * 0.2)
            output["cues"].append({"id": cue["id"], "lineId": cue["lineId"], "startUs": cue["startUs"], "endUs": cue["endUs"],
                                   "visibleStartUs": item["visible_start"], "visibleEndUs": item["visible_end"], "side": item["side"], "runs": runs})
            if s.get("countdown"):
                index = line_order[cue["lineId"]]
                vocal_us = vocal_starts[cue["lineId"]] if vocal_starts is not None else cue["startUs"]
                plan = countdown_plan(index, item["line"], previous_end_us, vocal_us)
                if plan:
                    # Keep the dots on their own row above the lyric block.
                    # 圆点单独占歌词块上方一行；若几乎顶到安全区，则再贴近字幕。
                    block_top = min(other["y"] for other in placed if other["visible_start"] == item["visible_start"] and other["visible_end"] == item["visible_end"])
                    dot_y = block_top - radius * 2 - max(14, s["rubySizePx"] * 0.55)
                    if dot_y < s["safeMarginYPx"] * 0.35:
                        dot_y = max(8, block_top - radius * 2 - 8)
                    if item["side"] == "center":
                        block = COUNTDOWN_DOTS * radius * 2 + (COUNTDOWN_DOTS - 1) * dot_gap
                        dot_x = (s["canvasWidth"] - block) / 2
                    elif item["side"] == "right":
                        block = plan["dots"] * radius * 2 + (plan["dots"] - 1) * dot_gap
                        dot_x = s["canvasWidth"] - s["safeMarginXPx"] - block
                    else:
                        dot_x = item["x"] if item["x"] is not None else s["safeMarginXPx"]
                    script = append_countdown(script, plan, dot_x, dot_y, radius, dot_gap, s)
                    output["countdowns"].append({"lineId": cue["lineId"], "side": item["side"], "x": dot_x, "y": dot_y, **plan})
            previous_end_us = max(previous_end_us, cue["endUs"])
    return output, script, font
