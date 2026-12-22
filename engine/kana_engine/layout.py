import json
from pathlib import Path

import regex

from .ass import AssRenderer, circle_path, drawing, event, header
from .errors import EngineError
from .project import quantized_range, resolve_asset, validate


NO_START = set("、。，．？！：；）］｝〉》」』】〕ぁぃぅぇぉっゃゅょァィゥェォッャュョー々")
NO_END = set("（［｛〈《「『【〔")
COUNTDOWN_DOTS = 4
COUNTDOWN_MIN_GAP_US = 2_000_000
COUNTDOWN_DOT_US = 1_000_000
COUNTDOWN_SECTION_GAP_US = 4_000_000
SUNG_COLOR = "#FFD950FF"


def groups(line, mode):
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
    """Estimate equal time for each grapheme or ruby group, in ASS centiseconds."""
    points = [start + (end-start)*i//count for i in range(count+1)]
    return iter(zip(points, points[1:]))


def row_width(items, gap):
    return sum(i["width"] for i in items) + max(0, len(items)-1)*gap


def wrap_units(units, available, gap):
    rows, row = [], []
    for unit in units:
        if unit is None:
            if row: rows.append(row); row = []
            continue
        if row and row_width(row + [unit], gap) > available:
            carry = []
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
    runs, script = [], ""
    for row, (base_h, ruby_h, base_top, ruby_top) in zip(rows, sizes):
        x = x_for_row(row)
        for unit in row:
            onset, finish = next(windows) if windows else (line_end, line_end)
            for kind, text, metrics, size, origin_y, tint in [
                ("body", unit["text"], unit["base"], style["fontSizePx"], y + ruby_h + (style["rubyGapPx"] if ruby_h else 0)-base_top, style["textColor"]),
                ("ruby", unit["reading"], unit["ruby"], style["rubySizePx"], y-ruby_top, style["rubyColor"]),
            ]:
                if not text: continue
                dx, dy, width, height = metrics
                left = x + (unit["width"] - width)/2
                run = {"kind": kind, "text": text, "x": left - dx, "y": origin_y, "size": size, "bounds": [left, origin_y+dy, width, height]}
                runs.append(run)
                if windows is None:
                    script += event(text, run["x"], run["y"], size, visible_start, visible_end, tint)
                else:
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
    return vocal_start_us - previous_end_us


def starts_section(index, line, previous_end_us, vocal_start_us):
    if index <= 0:
        return False
    return bool(line.get("paragraphBreakBefore")) or line_gap_us(previous_end_us, vocal_start_us) >= COUNTDOWN_SECTION_GAP_US


def countdown_plan(index, line, previous_end_us, vocal_start_us):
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
    start = (plan["startUs"] + 5000) // 10000
    end = max(start + 1, (plan["endUs"] + 5000) // 10000)
    span = end - start
    dots = plan["dots"]
    path = circle_path(radius)
    for remaining in range(dots, 0, -1):
        t0 = start + (dots - remaining) * span // dots
        t1 = end if remaining == 1 else start + (dots - remaining + 1) * span // dots
        if t1 <= t0:
            continue
        for index in range(remaining):
            left = x + index * (radius * 2 + gap)
            script += drawing(path, left, y, t0, t1, style["textColor"], style["outlineColor"], max(1.5, style["outlinePx"]))
    return script


def build_layout(project_path, *, vocal_starts=None):
    project_path = Path(project_path)
    project = validate(json.loads(project_path.read_text()), for_export=True)
    s = project["style"]
    font = resolve_asset(project_path, next(a for a in project["assets"] if a["id"] == s["fontAssetId"]))
    # First spike locks one known font. Additional font families need metadata support.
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
        available = full_available
        if available <= 0:
            raise EngineError("LAYOUT_OVERFLOW", "Subtitle margins leave no usable canvas")
        prepared = []
        for cue in sorted(project["cues"], key=lambda c: c["startUs"]):
            units = []
            for base, ruby in groups(lines[cue["lineId"]], s["mode"]):
                if base == "\n":
                    units.append(None); continue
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
                y = s["canvasHeight"] - s["safeMarginYPx"] - item["total_h"]
                if y < s["safeMarginYPx"]:
                    raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
                item.update(x=None, y=y, side="center", visible_start=item["cue"]["startUs"], visible_end=item["cue"]["endUs"])
                placed.append(item)
        else:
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
                if group_end < len(prepared):
                    visible_end = min(visible_end, prepared[group_end]["cue"]["startUs"])
                if visible_end <= visible_start:
                    raise EngineError("LAYOUT_OVERFLOW", "Paired subtitle window is empty")
                if not right:
                    y = s["canvasHeight"] - s["safeMarginYPx"] - left["total_h"]
                    if y < s["safeMarginYPx"]:
                        raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
                    left.update(x=None, y=y, side="center", visible_start=visible_start, visible_end=visible_end)
                    placed.append(left)
                else:
                    right_bottom = s["canvasHeight"] - s["safeMarginYPx"]
                    drop = max(pair_drop, right["total_h"] + max(28, s["fontSizePx"] * 0.55))
                    left_y = right_bottom - drop - left["total_h"]
                    right_y = right_bottom - right["total_h"]
                    if left_y < s["safeMarginYPx"] or right_y < s["safeMarginYPx"]:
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
                vocal = max(start, (vocal_starts[cue["lineId"]] + 5000)//10000)
                if vocal < end:
                    windows = fill_windows(vocal, end, sum(map(len, item["rows"])))
            if item["side"] == "center":
                x_for_row = lambda row, width=s["canvasWidth"], gap=gap: (width - row_width(row, gap))/2
            else:
                origin = item["x"]
                x_for_row = lambda row, origin=origin: origin
            runs, chunk = place_rows(item["rows"], item["sizes"], s, gap, x_for_row, item["y"], windows, visible_start, visible_end, end)
            script += chunk
            output["cues"].append({"id": cue["id"], "lineId": cue["lineId"], "startUs": cue["startUs"], "endUs": cue["endUs"],
                                   "visibleStartUs": item["visible_start"], "visibleEndUs": item["visible_end"], "side": item["side"], "runs": runs})
            if s.get("countdown"):
                index = line_order[cue["lineId"]]
                vocal_us = vocal_starts[cue["lineId"]] if vocal_starts is not None else cue["startUs"]
                plan = countdown_plan(index, item["line"], previous_end_us, vocal_us)
                if plan:
                    # Keep the dots on their own row above the lyric block.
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
