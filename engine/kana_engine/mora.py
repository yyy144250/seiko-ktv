"""Experimental Japanese singing alignment. Only consumes an existing review."""
from dataclasses import dataclass
import math
import unicodedata

from .layout import estimated_windows, fill_windows_from_words, groups
from .readings import hiragana
from .romaji import DIGRAPHS, MONO


@dataclass(frozen=True)
class Mora:
    kana: str
    phones: tuple[str, ...]
    group: int
    last_group: int


def _phones(kana, previous):
    if kana == "ん":
        return ("N",)
    if kana == "っ":
        return ("cl",)
    if kana == "ー":
        if previous and previous.phones[-1] in {"a", "i", "u", "e", "o"}:
            return (previous.phones[-1],)
        raise ValueError("长音前缺少元音")
    roman = DIGRAPHS.get(kana) or MONO.get(kana)
    if not roman:
        raise ValueError("有未注音或不支持的文字")
    return (roman[:-1], roman[-1]) if len(roman) > 1 else (roman,)


def particle_readings(surface, tagger):
    """Use UniDic pronunciation only for unannotated grammatical particles."""
    result, cursor = {}, 0
    for word in tagger(surface):
        pos = surface.find(word.surface, cursor)
        if pos < 0:
            raise ValueError("助词分词与原文不符")
        cursor = pos + len(word.surface)
        if word.feature.pos1 == "助詞" and word.surface in ("は", "へ", "を"):
            result[pos] = {"は": "わ", "へ": "え", "を": "お"}[word.surface]
    return result


def mora_sequence(line, particles=None):
    """Keep ruby groups intact and allow a contracted sound across two plain groups."""
    seq, cursor, adjacent = [], 0, False
    for i, (base, reading) in enumerate(groups(line, "ruby")):
        kana = hiragana(reading or (particles or {}).get(cursor, base))
        cursor += len(base)
        for char in kana:
            if char.isspace() or unicodedata.category(char).startswith("P"):
                adjacent = False
                continue
            if adjacent and seq[-1].kana + char in DIGRAPHS:
                prev = seq.pop()
                combined = prev.kana + char
                seq.append(Mora(combined, _phones(combined, prev), prev.group, i))
            else:
                seq.append(Mora(char, _phones(char, seq[-1] if adjacent else None), i, i))
            adjacent = True
    if not seq:
        raise ValueError("缺少可对齐的读音")
    return seq


def baseline(line, seq):
    """Sample the existing linear sweep at the start of each mora in its group."""
    units = groups(line, "ruby")
    a, b = ((line[k] + 5000) // 10000 for k in ("startUs", "endUs"))
    windows = fill_windows_from_words(a, b, [x for x, _ in units], line.get("words"))
    source = "words" if windows else "estimated"
    windows = windows or list(estimated_windows(a, b, units))
    lengths = [0] * len(units)
    for m in seq:
        lengths[m.group] += len(m.kana)
    used = [0] * len(units)
    result = []
    for m in seq:
        g = m.group
        lo, hi = windows[g]
        x = lo + (hi - lo) * used[g] / lengths[g]
        used[g] += len(m.kana)
        y = lo + (hi - lo) * used[g] / lengths[g]
        if m.last_group != g:
            y = windows[m.last_group][1]
        result.append((round(x * 10000), round(y * 10000)))
    return source, result


def absolute_intervals(seq, labels, intervals, offset, rate, sample_count):
    """Require every phone, in order. Never pad a missing prediction."""
    if [p for m in seq for p in m.phones] != list(labels) or len(labels) != len(intervals):
        raise ValueError("音素序列缺失或不一致")
    rows, cursor, previous = [], 0, 0
    for m in seq:
        times = []
        for phone in m.phones:
            begin, end = intervals[cursor]
            cursor += 1
            if not (math.isfinite(begin) and math.isfinite(end)):
                raise ValueError("非有限时间")
            a, b = [round((offset / rate + float(x)) * 1e6) for x in (begin, end)]
            if not previous <= a < b <= round((offset + sample_count) * 1e6 / rate) or begin < 0:
                raise ValueError("音素时间越界或重叠")
            previous = b
            times.append({"phone": phone, "startUs": a, "endUs": b})
        rows.append({"kana": m.kana, "group": m.group, "lastGroup": m.last_group,
                     "startUs": times[0]["startUs"], "endUs": times[-1]["endUs"], "phones": times})
    return rows


def guarded_timing(rows, start, end):
    """Use stable onsets as anchors. Keep the old rhythm between them."""
    if not rows:
        return []
    result = []
    anchors = [(0, start)]
    for i, row in enumerate(rows):
        starts = sorted(row[k] for k in ("startUs", "repeatStartUs", "tightStartUs"))
        ends = sorted(row[k] for k in ("endUs", "repeatEndUs", "tightEndUs"))
        a, b = starts[1], ends[1]
        reason = None
        if i == 0:
            reason = "保留句界"
        elif not 30000 <= b - a <= 3000000:
            reason = "时长异常"
        elif starts[-1] - starts[0] > 100000:
            reason = "裁剪敏感"
        elif a - anchors[-1][1] < 30000 or a >= end:
            reason = "边界冲突"
        elif abs(a - row["oldStartUs"]) > 600000:
            reason = "时间差过大"
        else:
            anchors.append((i, a))
        result.append(dict(row, fallback=reason))
    anchors.append((len(rows), end))
    for (i, a), (j, b) in zip(anchors, anchors[1:]):
        lo = rows[i]["oldStartUs"]
        hi = rows[j]["oldStartUs"] if j < len(rows) else end
        for k in range(i, j):
            row = result[k]
            for edge in ("StartUs", "EndUs"):
                old = row["old"+edge]
                fraction = ((old - lo) / (hi - lo) if hi > lo else
                            (k - i + int(edge == "EndUs")) / (j - i))
                row["safe"+edge] = round(a + (b - a) * min(1, max(0, fraction)))
    for row, following in zip(result, result[1:]):
        if row["fallback"] is None:
            ends = sorted(row[k] for k in ("endUs", "repeatEndUs", "tightEndUs"))
            if ends[-1] - ends[0] <= 100000 and row["safeStartUs"] < ends[1] <= following["safeStartUs"]:
                row["safeEndUs"] = ends[1]
    return result
