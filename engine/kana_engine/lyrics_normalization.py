"""Comparison keys only. All reading offsets refer to the untouched surface."""
from functools import lru_cache
import unicodedata

import regex

from .readings import hiragana, propose


def normalize_text(text):
    folded = hiragana(unicodedata.normalize("NFKC", text).casefold())
    return regex.sub(r"[^\p{L}\p{N}\p{M}]", "", folded)


def _kana(surface, readings, dictionary):
    # Apply overrides before folding width or case, which can change offsets.
    accepted = []
    for span in sorted(readings, key=lambda s: (bool(s.get("locked")), bool(s.get("confirmed"))),
                       reverse=True):
        start, end = span["start"], span["end"]
        reading = span.get("reading")
        if not (0 <= start < end <= len(surface) and reading and normalize_text(reading)):
            continue
        if not any(start < b and a < end for a, b, _ in accepted):
            accepted.append((start, end, reading))
    parts, previous = [], 0
    for start, end, reading in sorted(accepted):
        parts.extend([dictionary(surface[previous:start]), reading])
        previous = end
    parts.append(dictionary(surface[previous:]))
    return normalize_text("".join(parts))


def normalize_lines(lines):
    """Keep the dictionary cache local to this job, never across projects."""
    @lru_cache(maxsize=4096)
    def dictionary(fragment):
        text = unicodedata.normalize("NFKC", fragment)
        if not regex.search(r"\p{Han}", text):
            return text
        try:
            spans = propose(text)
        except (ImportError, RuntimeError, ValueError):
            return text
        for span in reversed(spans):
            text = text[:span["start"]] + span["reading"] + text[span["end"]:]
        return text

    return [{"id": line["id"], "surface": line["surface"], "originalIndex": index,
             "paragraphBreakBefore": bool(line.get("paragraphBreakBefore")),
             "normalizedText": normalize_text(line["surface"]),
             "normalizedKana": _kana(line["surface"], line.get("readings", []), dictionary)}
            for index, line in enumerate(lines)]


def similarity(a, b):
    """Normalized Levenshtein similarity. Two empty keys supply no evidence."""
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if len(a) > len(b):
        a, b = b, a
    if a in b:
        return len(a) / len(b)
    if set(a).isdisjoint(b):
        return 0.0
    # Myers' bit-vector recurrence. One bit per row of the edit-distance matrix.
    masks = {}
    for index, char in enumerate(a):
        masks[char] = masks.get(char, 0) | (1 << index)
    positive, negative = ~0, 0
    distance, last = len(a), 1 << (len(a) - 1)
    for char in b:
        equal = masks.get(char, 0)
        vertical = equal | negative
        horizontal = (((equal & positive) + positive) ^ positive) | equal
        plus = negative | ~(horizontal | positive)
        minus = positive & horizontal
        distance += bool(plus & last) - bool(minus & last)
        positive = (minus << 1) | ~(vertical | (plus << 1) | 1)
        negative = ((plus << 1) | 1) & vertical
    return 1 - distance / len(b)


def line_similarity(left, right):
    score = similarity(left["normalizedText"], right["normalizedText"])
    if score == 1 or (left["normalizedText"] == left["normalizedKana"]
                      and right["normalizedText"] == right["normalizedKana"]):
        return score
    return max(score, similarity(left["normalizedKana"], right["normalizedKana"]))
