import json
from pathlib import Path

import regex

from .ass import AssRenderer, event, header
from .errors import EngineError
from .project import quantized_range, resolve_asset, validate


NO_START = set("、。，．？！：；）］｝〉》」』】〕ぁぃぅぇぉっゃゅょァィゥェォッャュョー々")
NO_END = set("（［｛〈《「『【〔")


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
    output = {"layoutVersion": 1, "mode": s["mode"], "width": s["canvasWidth"], "height": s["canvasHeight"], "fontSha256": next(a["sha256"] for a in project["assets"] if a["id"] == s["fontAssetId"]), "cues": []}
    script = header(s["canvasWidth"], s["canvasHeight"], family, s["fontSizePx"], s["outlinePx"], s["textColor"], s["outlineColor"])
    with AssRenderer(font, family) as renderer:
        gap = max(2, s["fontSizePx"] * 0.04)
        available = s["canvasWidth"] - 2 * s["safeMarginXPx"]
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
            rows, row = [], []
            def row_width(items): return sum(i["width"] for i in items) + max(0, len(items)-1)*gap
            for unit in units:
                if unit is None:
                    if row: rows.append(row); row = []
                    continue
                if row and row_width(row + [unit]) > available:
                    carry = []
                    while row and (unit["text"][0] in NO_START or row[-1]["text"][-1] in NO_END):
                        carry.insert(0, row.pop())
                        if carry[0]["text"][0] not in NO_START and (not row or row[-1]["text"][-1] not in NO_END): break
                    if not row:
                        raise EngineError("LAYOUT_OVERFLOW", "Cannot wrap without violating punctuation boundaries")
                    rows.append(row); row = carry
                row.append(unit)
                if row_width(row) > available:
                    raise EngineError("LAYOUT_OVERFLOW", "Cannot fit punctuation group")
            if row: rows.append(row)
            if len(rows) > s["maxLines"]:
                raise EngineError("LAYOUT_OVERFLOW", "Too many visual subtitle lines; split the lyric or reduce font size")
            sizes = []
            for row in rows:
                base_top = min(u["base"][1] for u in row)
                base_h = max(u["base"][1]+u["base"][3] for u in row)-base_top
                ruby_top = min((u["ruby"][1] for u in row if u["ruby"]), default=0)
                ruby_h = max((u["ruby"][1]+u["ruby"][3] for u in row if u["ruby"]), default=0)-ruby_top
                sizes.append((base_h, ruby_h, base_top, ruby_top))
            total_h = sum(b + r + (s["rubyGapPx"] if r else 0) for b, r, _, _ in sizes) + max(0, len(rows)-1)*s["lineGapPx"]
            y = s["canvasHeight"] - s["safeMarginYPx"] - total_h
            if y < s["safeMarginYPx"]:
                raise EngineError("LAYOUT_OVERFLOW", "Subtitle block exceeds vertical safe area")
            runs = []
            start, end = quantized_range(cue)
            windows = None
            if vocal_starts is not None:
                vocal = max(start, (vocal_starts[cue["lineId"]] + 5000)//10000)
                if vocal < end:
                    windows = fill_windows(vocal, end, sum(map(len, rows)))
            for row, (base_h, ruby_h, base_top, ruby_top) in zip(rows, sizes):
                x = (s["canvasWidth"] - row_width(row))/2
                for unit in row:
                    onset, finish = next(windows) if windows else (end, end)
                    for kind, text, metrics, size, origin_y, tint in [
                        ("body", unit["text"], unit["base"], s["fontSizePx"], y + ruby_h + (s["rubyGapPx"] if ruby_h else 0)-base_top, s["textColor"]),
                        ("ruby", unit["reading"], unit["ruby"], s["rubySizePx"], y-ruby_top, s["rubyColor"]),
                    ]:
                        if not text: continue
                        dx, dy, width, height = metrics
                        left = x + (unit["width"] - width)/2
                        run = {"kind": kind, "text": text, "x": left - dx, "y": origin_y, "size": size, "bounds": [left, origin_y+dy, width, height]}
                        runs.append(run)
                        if onset > start:
                            script += event(text, run["x"], run["y"], size, start, onset, tint)
                        if onset < end:
                            run["fillCs"] = [onset, finish]
                            script += event(text, run["x"], run["y"], size, onset, end, tint, max(1, finish-onset))
                    x += unit["width"] + gap
                y += base_h + ruby_h + (s["rubyGapPx"] if ruby_h else 0) + s["lineGapPx"]
            output["cues"].append({"id": cue["id"], "startUs": cue["startUs"], "endUs": cue["endUs"], "runs": runs})
    return output, script, font
