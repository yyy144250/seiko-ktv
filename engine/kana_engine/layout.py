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
- `next(windows)`：从迭代器取出下一个填色窗口；`estimated_windows` 返回的是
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


def _canonical(text):
    """Ignore non-singing separators without changing the rendered lyric."""
    return regex.sub(r"[\s\p{P}]", "", unicodedata.normalize("NFC", text))


def estimated_windows(start, end, lyric_groups):
    """Estimate duration from kana when the line has no usable word alignment."""
    weights = [len(regex.sub("[ぁぃぅぇぉゃゅょゎァィゥェォャュョヮ]", "", _canonical(reading or base)))
               for base, reading in lyric_groups]
    total = sum(weights) or 1
    last, count = start, 0
    for weight in weights:
        count += weight
        finish = start + (end - start) * count // total
        yield min(last, end - 1), max(start + 1, finish)
        last = finish


def fill_windows_from_words(start, end, group_texts, words):
    """Intersect word and display spans in NFC code points, as in karaoke-fill.mjs.

    Split only inside a word. A ruby group can also cover several words.
    Keep actual word boundaries and gaps instead of redistributing the line.
    """
    if not words or not group_texts:
        return None
    spans, pending, previous = [], "", -1
    for word in words:
        if not isinstance(word, dict) or not isinstance(word.get("text"), str):
            return None
        text = _canonical(word["text"])
        if not text:
            continue
        begin, finish = word.get("startUs"), word.get("endUs")
        if type(begin) is not int or type(finish) is not int or not 0 <= begin <= finish or begin < previous:
            return None
        a, b = (begin + 5000) // 10000, (finish + 5000) // 10000
        if a < start or b > end or (pending and (previous + 5000) // 10000 != a):
            return None
        previous = finish
        if a == b:
            if spans and spans[-1][2] == a and not pending:
                spans[-1][0] += text
            else:
                pending += text
            continue
        spans.append([pending + text, a, b])
        pending = ""
    texts = [_canonical(group) for group in group_texts]
    if pending or not spans or "".join(span[0] for span in spans) != "".join(texts):
        return None
    offsets = []
    for text, a, b in spans:
        points = [a + (b - a) * i // len(text) for i in range(len(text) + 1)]
        offsets.extend(zip(points, points[1:]))
    windows, cursor, last = [], 0, start
    for text in texts:
        if not text:
            windows.append((min(last, end - 1), last))
            continue
        onset = offsets[cursor][0]
        cursor += len(text)
        last = offsets[cursor - 1][1]
        windows.append((onset, last))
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


def place_rows(rows, sizes, style, gap, x_for_row, y, windows, visible_start, visible_end, line_end, curves=None):
    """把各行单元放到画布坐标，并生成对应的 ASS Dialogue 事件。

    输入：
    - rows / sizes：折行结果与 `measure_rows` 的尺寸。
    - style：字体、颜色、间距。
    - gap：单元间距像素。
    - x_for_row：函数，输入一行，返回该行左边缘 x。
    - y：本块顶部 y。
    - windows：`estimated_windows` 迭代器，或 `None`（静态字幕）。
    - visible_start / visible_end / line_end：均为 ASS 厘秒。visible_* 是
      含 lead-in / 成对显示的可见窗口；line_end 是切换到整句已唱色的时刻，包含变色延后量。
    输出：`(runs, script)`。runs 写入 layout.json；script 为 ASS 事件文本。
    卡拉 OK 时 run 可带 `fillCs: [onset, finish]`（厘秒）。
    失败：无。测量失败已在更早阶段抛出。
    """
    runs, script = [], ""
    for row, (base_h, ruby_h, base_top, ruby_top) in zip(rows, sizes):
        x = x_for_row(row)
        for unit in row:
            # 无 windows 时整句静态显示；有 windows 时按单元依次取填色区间。
            curve = next(curves) if curves else None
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
                if curve:
                    run["fillCurve"] = curve
                    run["fillCs"] = [curve[0][0], curve[-1][1]]
                    script += event(text, run["x"], run["y"], size, visible_start, visible_end, tint)
                    script += event(text, run["x"], run["y"], size, curve[0][0], visible_end,
                                    SUNG_COLOR, curve=curve, bounds=run["bounds"])
                elif windows is None:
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
    """只在第一句开唱前显示一次。段落和间奏仅影响配对。"""
    if index != 0 or vocal_start_us < COUNTDOWN_MIN_GAP_US:
        return None
    gap = vocal_start_us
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


def build_layout(project_path, *, vocal_starts=None, fill_words=None, fill_moras=None, overlays=None, karaoke=True, hold_ms=0, fill_lead_ms=0):
    """校验工程、测量字形、排版，并生成 layout 字典与 ASS 脚本。

    输入：
    - project_path：工程 JSON 路径。
    - vocal_starts：可选，`lineId -> 开唱微秒`。传入后用开唱时间计算倒计时，
      不传则用 Cue 的 `startUs`，字幕静态显示。
    - karaoke：传入开唱时间时是否渐进填色，关闭后仍按开唱时间倒计时。
    - fill_lead_ms：正值提前变色，负值延后，受本组可见窗口限制，保留音拍长度和停顿。
    - hold_ms：整组唱完后额外显示的毫秒数，不改变演唱和填色时间。
    - fill_words：可选，`lineId -> [{text,startUs,endUs}]`。能映射到排版组时
      用声学词时间填色，否则按读音长度估算。
    - overlays：可选，`lineId -> {romaji, translation, chorus}`，画在主字幕旁。
    输出：三元组 `(layout, script, font)`。
    - layout：含画布尺寸、每句 runs（像素坐标）、countdowns。Cue 时间仍为
      微秒；runs 里的 `fillCs` 为厘秒。
    - script：完整 ASS 文本。
    - font：字体文件 `pathlib.Path`。
    失败：校验失败、字体不是捆绑的 Noto Sans CJK JP、布局模式非法、
    单组过宽、超过 `maxLines`、超出安全区、成对窗口为空时抛 `EngineError`。
    """
    if type(fill_lead_ms) is not int or not -200 <= fill_lead_ms <= 200 or fill_lead_ms % 10:
        raise ValueError("Fill lead must be -200 to 200 ms in 10 ms steps")
    if type(hold_ms) is not int or not 0 <= hold_ms <= 1500:
        raise ValueError("Subtitle hold must be an integer from 0 to 1500 ms")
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
                    drop = max(pair_drop, left["total_h"] + max(28, s["fontSizePx"] * 0.55))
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

        radius = max(3, s["fontSizePx"] * 0.16)
        dot_gap = max(2, s["fontSizePx"] * 0.14)
        dot_border = max(1.5, s["outlinePx"])
        clearance = max(2*dot_border + 2, s["rubySizePx"] * 0.55)
        line_order = {line["id"]: line["order"] for line in project["lines"]}
        appear_by_index = {}
        for item in prepared:
            cue = item["cue"]
            index = line_order[cue["lineId"]]
            vocal_us = vocal_starts[cue["lineId"]] if vocal_starts is not None else cue["startUs"]
            plan = countdown_plan(index, item["line"], 0, vocal_us) if s.get("countdown") else None
            item["count_in"] = plan
            appear_by_index[index] = min(cue["startUs"], plan["startUs"]) if plan else cue["startUs"]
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
            # Reserve a separate row for the entire opening group, even after the dots disappear.
            if any(item["count_in"] for item in window):
                top = min(item["y"] for item in window)
                shift = max(0, s["safeMarginYPx"] + 2*radius + clearance + dot_border - top)
                for item in window:
                    item["y"] += shift
                    if item["y"] + item["total_h"] > s["canvasHeight"] - s["safeMarginYPx"]:
                        raise EngineError("LAYOUT_OVERFLOW", "No space for opening countdown")
            # Extend the whole group once. Keep cue endUs for the last sung
            # syllable, and give the next group's lead-in priority.
            until = min(window[-1]["visible_end"] + hold_ms * 1000, project["media"]["durationUs"])
            if next_appear is not None:
                until = min(until, next_appear)
            for item in window:
                item["visible_start"] = min(item["visible_start"], appear)
                item["visible_end"] = until
        for item in placed:
            cue = item["cue"]
            start, end = quantized_range(cue)
            visible_start = (item["visible_start"] + 5000) // 10000
            visible_end = max(visible_start + 1, (item["visible_end"] + 5000) // 10000)
            windows = None
            advance = 0
            if karaoke and vocal_starts is not None:
                # 填色从开唱厘秒开始，且不得早于 Cue 量化起点；若开唱已不早于
                # 句末，则退回静态显示。有词时间时优先按词窗口填色。
                vocal = max(start, (vocal_starts[cue["lineId"]] + 5000)//10000)
                if vocal < end:
                    # Bracketed readings are a display decoration, not part of ASR text.
                    lyric_groups = [g for g in groups(item["line"], "ruby") if g[0] != "\n"]
                    group_texts = [base for base, reading in lyric_groups]
                    mapped = fill_windows_from_words(vocal, end, group_texts, (fill_words or {}).get(cue["lineId"]))
                    windows = iter(mapped) if mapped else estimated_windows(vocal, end, lyric_groups)
                    # Shift only after matching acoustic timestamps. The saved timings stay unchanged.
                    earliest = max(0, vocal - visible_start)
                    latest = min(0, end - visible_end)
                    advance = max(latest, min(fill_lead_ms // 10, earliest))
                    if advance:
                        windows = ((a - advance, b - advance) for a, b in windows)
            if item["side"] == "center":
                x_for_row = lambda row, width=s["canvasWidth"], gap=gap: (width - row_width(row, gap))/2
            else:
                origin = item["x"]
                x_for_row = lambda row, origin=origin: origin
            curves = (fill_moras or {}).get(cue["lineId"]) if windows else None
            if curves and advance:
                curves = [[[a - advance, b - advance, w] for a, b, w in curve] for curve in curves]
            # 延后变色时，等最后一个字扫完再切换到停留期间的纯高亮层。
            fill_end = end - min(0, advance)
            runs, chunk = place_rows(item["rows"], item["sizes"], s, gap, x_for_row, item["y"], windows,
                                     visible_start, visible_end, fill_end, iter(curves) if curves else None)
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
            plan = item["count_in"]
            if plan:
                dot_y = item["y"] - radius*2 - clearance
                block = plan["dots"] * radius*2 + (plan["dots"]-1)*dot_gap
                dot_x = (s["canvasWidth"]-block)/2 if item["side"] == "center" else item["x"]
                script = append_countdown(script, plan, dot_x, dot_y, radius, dot_gap, s)
                output["countdowns"].append({"lineId": cue["lineId"], "side": item["side"], "x": dot_x,
                                             "y": dot_y, "radius": radius, "gap": dot_gap, "border": dot_border, **plan})
    return output, script, font
