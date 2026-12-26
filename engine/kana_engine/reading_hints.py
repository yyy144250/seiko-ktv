"""Additional hypotheses only. No audio scores or acceptance rules live here."""
from collections import defaultdict
from functools import lru_cache
import warnings

import regex

from .readings import hiragana
from .runtime import resource_root


def load_hints(path=None):
    source = path or resource_root() / "resources/readings/lyric-hints.tsv"
    result = {}
    for n, row in enumerate(source.read_text(encoding="utf-8").splitlines(), 1):
        if not row.strip() or row.startswith("#"):
            continue
        word, _, text = row.partition("\t")
        readings = text.split()
        if (not regex.fullmatch(r"[\p{Han}々ぁ-ゖ]+", word) or word in result or not readings
                or len(set(readings)) != len(readings)
                or any(not regex.fullmatch(r"[ぁ-ゖー]{1,12}", value) for value in readings)):
            raise ValueError(f"Invalid or duplicate reading hint on line {n}")
        result[word] = tuple(readings)
    return result


def candidate_lookup(lines, supplemental=None):
    """Keep the tokenizer, cache and confirmed readings local to this job."""
    from fugashi import Tagger

    tagger = Tagger()
    if supplemental is None:
        try:
            supplemental = load_hints()
        except (OSError, ValueError) as error:
            warnings.warn(f"Skipping optional lyric hints: {error}", RuntimeWarning)
            supplemental = {}
    confirmed = defaultdict(set)
    for line in lines:
        for span in line.get("readings", []):
            if (line.get("confirmed") or line.get("readingsConfirmed")
                    or span.get("confirmed") or span.get("locked")):
                word = line["surface"][span["start"]:span["end"]]
                confirmed[word].add(hiragana(span["reading"]))

    @lru_cache(maxsize=4096)
    def lookup(word, suffix):
        # Require a single token spanning the requested spelling. Do not join
        # independently guessed readings of individual characters.
        sources = {}
        for text in (word, word+suffix) if suffix else (word,):
            for nodes in tagger.nbestToNodeList(text, 24):
                if not nodes or not nodes[0].surface.startswith(word):
                    continue
                token = nodes[0]
                tail = token.surface[len(word):]
                kana = hiragana(getattr(token.feature, "kana", None) or "")
                if not kana.endswith(tail):
                    continue
                reading = kana[:len(kana)-len(tail)]
                if regex.fullmatch(r"[ぁ-ゖー]{1,12}", reading):
                    sources[reading] = "unidic"
        for reading in supplemental.get(word, ()):
            sources.setdefault(reading, "supplement")
        for reading in confirmed.get(word, ()):
            if regex.fullmatch(r"[ぁ-ゖー]{1,12}", reading):
                sources[reading] = "confirmed"
        return sources

    def candidates(line, span):
        word = line["surface"][span["start"]:span["end"]]
        following = line["surface"][span["end"]:]
        suffix = regex.match(r"[ぁ-ゖ]{0,6}", following)[0]
        return lookup(word, suffix)

    return candidates
