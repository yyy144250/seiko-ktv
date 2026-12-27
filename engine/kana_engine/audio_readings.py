"""Independent kana-only decoding. The decoder never receives the reference lyrics."""
from functools import partial
from pathlib import Path
import os

import regex

from .asr import faster_whisper_device, model_installed, resolve_model_path, transcription_options
from .lyrics_normalization import normalize_text, similarity
from .models import ASR_MODELS, asr_backend, resolve_asr_model
from .reading_hints import candidate_lookup
from .reading_scores import faster_score, mlx_score

KANA = regex.compile(r"[ぁ-ゖー]+")
MAX_CLIP_US = 25_000_000


def _suppressed(eot, decode, encode):
    # A few kana consist of multiple byte tokens. Keep their components, too.
    allowed = regex.compile(r"[ぁ-ゖァ-ヶー 　。、！？,.!?]+")
    pieces = {token for i in range(ord("ぁ"), ord("ゖ")+1) for token in encode(chr(i))}
    return [i for i in range(eot) if i not in pieces and not allowed.fullmatch(decode([i]))]


def _backend(model_id):
    backend = asr_backend()
    cache = Path(os.environ.get("KANA_MODEL_DIR", ".local/models")) / "asr"
    path = resolve_model_path(resolve_asr_model(model_id)["id"], cache, download=False)
    options = {**transcription_options(backend), "word_timestamps": False}
    if backend == "mlx":
        from .mlx_runtime import mlx_device
        cpu = mlx_device()["device"] == "cpu"
        if cpu:
            from whisper.tokenizer import get_tokenizer
            from .whisper_cpu import cpu_score, load_cpu
            model = load_cpu(path)
            options["fp16"] = False
        else:
            from mlx_whisper import transcribe
            from mlx_whisper.tokenizer import get_tokenizer
        tokenizer = get_tokenizer(True, num_languages=100, language="ja", task="transcribe")
        suppressed = _suppressed(tokenizer.eot, tokenizer.decode, tokenizer.encode)
        options["verbose"] = None
        score = partial(cpu_score, model, tokenizer) if cpu else partial(mlx_score, path, tokenizer)

        def decode(pcm):
            if cpu:
                return model.transcribe(pcm, suppress_tokens=suppressed.copy(), **options)["segments"]
            result = transcribe(pcm, path_or_hf_repo=str(path), suppress_tokens=suppressed.copy(), **options)
            return result["segments"]
    else:
        from faster_whisper import WhisperModel
        device = faster_whisper_device()
        try:
            model = WhisperModel(str(path), device=device["device"], compute_type=device["compute_type"],
                                 local_files_only=True)
        except Exception:
            if device["device"] != "cuda":
                raise
            model = WhisperModel(str(path), device="cpu", compute_type="int8", local_files_only=True)
        score = partial(faster_score, model)
        tokenizer = model.hf_tokenizer
        suppressed = _suppressed(tokenizer.token_to_id("<|endoftext|>"), tokenizer.decode,
                                 lambda s: tokenizer.encode(s, add_special_tokens=False).ids)

        def decode(pcm):
            segments, _ = model.transcribe(pcm, suppress_tokens=suppressed.copy(), **options)
            return [dict(text=s.text, avg_logprob=s.avg_logprob, no_speech_prob=s.no_speech_prob,
                         compression_ratio=s.compression_ratio) for s in segments]
    return decode, score


def _reference(lines):
    text, spans = "", []
    for line in lines:
        surface, cursor = line["surface"], 0
        for r in line.get("readings", []):
            text += normalize_text(surface[cursor:r["start"]])
            reading = normalize_text(r["reading"])
            if not (line.get("confirmed") or line.get("readingsConfirmed") or r.get("confirmed") or r.get("locked")):
                spans.append((line, r, len(text), len(text)+len(reading)))
            text += reading
            cursor = r["end"]
        text += normalize_text(surface[cursor:])
    return text, spans


def _matches(text, prefix, suffix, length):
    # Check all slot widths. A lazy match alone would hide repeated suffixes.
    return [match for width in range(max(1, length-3), min(12, length+3)+1)
            for match in regex.finditer(prefix+f"(.{{{width}}})"+suffix, text, overlapped=True)]


def _heard(segments):
    if not segments or any(s.get("no_speech_prob", 1) > .45 or s.get("avg_logprob", -10) < -.9
                           or s.get("compression_ratio", 0) > 2.4 for s in segments):
        return ""
    return normalize_text("".join(s["text"] for s in segments))


def compare_readings(lines, segments):
    """Require an unambiguous, anchored pronunciation in a matching clip."""
    heard = _heard(segments)
    ref, spans = _reference(lines)
    if not KANA.fullmatch(heard) or not KANA.fullmatch(ref):
        return []
    close_clip = similarity(ref, heard) >= .63
    changes = []
    for line, span, start, end in spans:
        left, right = ref[max(0,start-5):start], ref[end:end+5]
        if len(left)+len(right) < 3:
            continue
        # Require exact surrounding kana. Match clip boundaries literally and
        # reject repeated contexts, rather than assigning the first occurrence.
        prefix = regex.escape(left) if start >= 5 else "^"+regex.escape(left)
        suffix = regex.escape(right) if end+5 <= len(ref) else regex.escape(right)+"$"
        # Permit trailing or leading audio outside two sufficiently long anchors.
        # The same test applies to every word, including words absent from UniDic.
        if min(len(left), len(right)) >= 2 and len(left)+len(right) >= 6:
            prefix, suffix = regex.escape(left), regex.escape(right)
        source = _matches(ref, prefix, suffix, end-start)
        matches = _matches(heard, prefix, suffix, end-start)
        if len(source) != 1 or source[0].start(1) != start or len(matches) != 1:
            continue
        candidate = matches[0][1]
        if candidate == ref[start:end] or candidate[0] in "ぁぃぅぇぉゃゅょっんー":
            continue
        if not close_clip and similarity(ref[:start]+candidate+ref[end:], heard) < .63:
            continue
        word = line["surface"][span["start"]:span["end"]]
        if not regex.search(r"\p{Han}", word):
            continue
        # Discovery is never enough to edit a draft.
        changes.append(dict(id=line["id"], surface=line["surface"], start=span["start"], end=span["end"],
                            word=word, before=span["reading"], reading=candidate, strong=False))
    return changes


def _recover(lines, heard, lookup, occupied, retry):
    """Find missed slots. Require actual decoded kana for every hypothesis."""
    if not KANA.fullmatch(heard):
        return []
    ref, spans = _reference(lines)
    baseline = similarity(ref, heard)
    proposals = []
    for line, span, a, b in spans:
        if (line["id"], span["start"]) in occupied:
            continue
        word = line["surface"][span["start"]:span["end"]]
        if not regex.search(r"\p{Han}", word):
            continue
        hints = lookup(line, span)
        options = {}
        # An unlisted reading can be recovered between two exact two-kana
        # anchors on a retry. For dictionary hints one side may be shorter.
        for nl, nr in ((2, 2), (1, 2), (2, 1), (0, 4), (4, 0)):
            if a < nl or len(ref)-b < nr or (not nl and a) or (not nr and b != len(ref)):
                continue
            left = regex.escape(ref[a-nl:a]) if nl else "^"
            right = regex.escape(ref[b:b+nr]) if nr else "$"
            source = _matches(ref, left, right, b-a)
            matches = _matches(heard, left, right, b-a)
            if len(source) != 1 or source[0].start(1) != a or len(matches) != 1:
                continue
            kana = matches[0][1]
            if kana == ref[a:b]:
                options.clear()
                break
            if kana[0] in "ぁぃぅぇぉゃゅょっんー":
                continue
            if kana not in hints:
                if not (retry and nl == nr == 2 and len(kana) >= 2):
                    continue
                # Repeating a vowel while singing does not imply a new spelling.
                if regex.sub(r"([あいうえお])\1+", r"\1", kana) == ref[a:b]:
                    continue
            revised = similarity(ref[:a]+kana+ref[b:], heard)
            if revised >= .63 and revised > baseline:
                options[kana] = hints.get(kana)
        if len(options) == 1:
            kana, hint = next(iter(options.items()))
            proposals.append(dict(id=line["id"], surface=line["surface"], start=span["start"],
                                  end=span["end"], word=word, before=span["reading"], reading=kana,
                                  strong=False, hint=hint, retry=retry))
    return proposals


def _left_contexts(left):
    """Keep three exact kana even when a preceding long vowel was sung as one."""
    if len(left) >= 3:
        yield left[-3:]
    if len(left) >= 4 and regex.search(r"(?:[おこごそぞとどのほぼぽもよょろうゅゆ]う|[えけげせぜてでねへべぺめれ]い)$", left):
        yield left[-4:-1]


def _compound_candidates(lines, heard, found, lookup):
    """Try adjacent, editable kanji spans together when individual slots failed."""
    if not KANA.fullmatch(heard):
        return []
    ref, spans = _reference(lines)
    baseline = similarity(ref, heard)
    runs = []
    for line, span, a, b in spans:
        if not regex.fullmatch(r"[\p{Han}々]+", line["surface"][span["start"]:span["end"]]):
            continue
        if not runs or runs[-1][-1][0] is not line or runs[-1][-1][1]["end"] != span["start"]:
            runs.append([])
        runs[-1].append((line, span, a, b))
    proposals = []
    for run in runs:
        line, first, a, _ = run[0]
        _, last, _, b = run[-1]
        if len(run) < 2 or a < 3 or b+3 > len(ref) or b-a > 12:
            continue
        span = dict(start=first["start"], end=last["end"], reading="".join(r["reading"] for _, r, _, _ in run))
        if any(c["id"] == line["id"] and c["start"] < span["end"] and span["start"] < c["end"] for c in found):
            continue
        right = ref[b:b+3]
        source = _matches(ref, ref[a-3:a], right, b-a)
        if len(source) != 1 or source[0].start(1) != a:
            continue
        for left in _left_contexts(ref[:a]):
            matches = _matches(heard, left, right, b-a)
            if matches:
                break
        if len(matches) != 1:
            continue
        kana = matches[0][1]
        revised = similarity(ref[:a]+kana+ref[b:], heard)
        if len(kana) < 2 or kana[0] in "ぁぃぅぇぉゃゅょっんー" or revised <= baseline or revised < .63:
            continue
        hint = lookup(line, span).get(kana) if lookup else None
        proposals.append(dict(id=line["id"], surface=line["surface"], start=span["start"], end=span["end"],
                              word=line["surface"][span["start"]:span["end"]], before=span["reading"],
                              reading=kana, strong=False, hint=hint))
    return proposals


def check_audio(lines, pcm, decode, *, lookup=None, original=None):
    """Batch nearby lines to provide context without crossing long silences."""
    groups, previous, boundary = [], 0, True
    for line in lines:
        start, end = line.get("startUs"), line.get("endUs")
        if (type(start) is not int or type(end) is not int or not previous <= start < end
                or end > len(pcm)*1e6/16000+50_000 or end-start > MAX_CLIP_US
                or not KANA.fullmatch(_reference([line])[0])):
            # An English line or unknown kanji must not invalidate its neighbours.
            boundary = True
            continue
        if boundary or start-previous > 1_500_000 or end-groups[-1][0]["startUs"] > 18_000_000:
            groups.append([])
            boundary = False
        groups[-1].append(line)
        previous = end
    changes, checked_ids = [], []
    for i, group in enumerate(groups):
        ref, spans = _reference(group)
        if not spans or not KANA.fullmatch(ref):
            continue
        start = max(group[0]["startUs"]-250_000, groups[i-1][-1]["endUs"] if i else 0)
        end = group[-1]["endUs"]+250_000
        if i+1 < len(groups):
            end = min(end, groups[i+1][0]["startUs"])
        segments = decode(pcm[start*16//1000:end*16//1000].copy())
        found = compare_readings(group, segments)
        heard = _heard(segments)
        if lookup is not None:
            occupied = {(c["id"], c["start"]) for c in found}
            found.extend(_recover(group, heard, lookup, occupied, False))
            if similarity(ref, heard) < .63:
                occupied.update((c["id"], c["start"]) for c in found)
                for line in group:
                    if not _reference([line])[1]:
                        continue
                    # Change audio or context on a weak first pass. Never pass
                    # the reference or dictionary suggestions to the decoder.
                    track = original if original is not None else pcm
                    pad = 250_000 if original is not None or len(group)>1 else 1_400_000
                    lo = max(0, line["startUs"]-pad)*16//1000
                    hi = (line["endUs"]+pad)*16//1000
                    try:
                        second = _heard(decode(track[lo:hi].copy()))
                    except (ValueError, RuntimeError):
                        # An optional retry must not erase the primary results.
                        continue
                    found.extend(_recover([line], second, lookup, occupied, True))
        found.extend(_compound_candidates(group, heard, found, lookup))
        changes.extend(found)
        checked_ids.extend(dict.fromkeys(line["id"] for line, *_ in spans))
    return {"checked": len(checked_ids), "checkedIds": checked_ids, "changes": changes}


def _word_interval(line, change):
    """Map code-point boundaries to whole aligned words. Never guess a partial word."""
    def compact(text):
        return regex.sub(r"\s", "", text)

    surface = compact(line["surface"])
    start, end = (len(compact(line["surface"][:change[key]])) for key in ("start", "end"))
    cursor, previous = 0, line["startUs"]
    first = last = None
    for word in line.get("words") or []:
        text = compact(word.get("text", ""))
        if not text:
            continue
        a, b = word.get("startUs"), word.get("endUs")
        if (not surface.startswith(text, cursor) or type(a) is not int or type(b) is not int
                or not previous <= a <= b <= line["endUs"]):
            return None
        if cursor == start:
            first = a
        cursor += len(text)
        if cursor == end:
            last = b
        previous = b
    if cursor == len(surface) and first is not None and last is not None and last > first:
        return first, last
    return None


def _repeat_vote(heard, left, right, before, candidate):
    # A repeat is useful only when the word and nearby context can be located.
    # Allow distant kana errors but reject recordings containing both versions.
    def anchored(word):
        if len(right) >= 3 and any(heard.count(prefix+word+right[:3]) == 1
                                   for prefix in _left_contexts(left)):
            return True
        return any(left[len(left)-a:] + word + right[:b] in heard
                   for a in range(min(4, len(left))+1)
                   for b in range(min(4, len(right))+1) if a+b >= 4)
    new, old = anchored(candidate), anchored(before)
    return "unclear" if new == old else "candidate" if new else "original"


def _decision(evidence, expected, word_timed, before, candidate):
    # Orthographic differences that can represent the same sound are not
    # resolvable by listening. Never turn a phonetic spelling into an edit.
    fold = str.maketrans("ぢづ", "じず")
    if before.translate(fold) == candidate.translate(fold):
        return "homophone"
    if not word_timed:
        return "no-word-time"
    if len(evidence) != expected or expected < 2:
        return "incomplete"
    if all(e["margin"] < 0 for e in evidence):
        return "original"
    if any(e["margin"] < .5 or e["vote"] == "original" for e in evidence):
        return "disagreement"
    if any(e["gain"] < .5 or e["candidateLogp"] < -2.5 for e in evidence):
        return "weak-audio"
    # The same decoder hearing its own guess twice on the two mixes is
    # not independent confirmation when another decoder could not repeat it.
    if {e["model"] for e in evidence if e["vote"] == "candidate"} != {e["model"] for e in evidence}:
        return "no-repeat"
    return "supported"


def verify_candidates(report, lines, tracks, models, backend, progress=None):
    """Verify only discovered differences. Load one model at a time."""
    from collections import defaultdict

    by_id = {line["id"]: line for line in lines}
    pending = defaultdict(list)
    for change in report["changes"]:
        pending[change["id"]].append(change)
        change["evidence"] = []
    if not pending:
        return report
    count = 0
    total = len(models) * len(tracks) * len(pending)
    for model_id in models:
        try:
            decode, score = backend(model_id)
        except Exception:
            # A missing verification pass must not lower the acceptance threshold.
            continue
        for track, pcm in tracks.items():
            for line_id, changes in pending.items():
                count += 1
                if progress:
                    progress(count, total)
                line = by_id[line_id]
                start = max(0, line["startUs"]-250_000)
                stop = line["endUs"]+250_000
                clip = pcm[start*16//1000:stop*16//1000].copy()
                ref, spans = _reference([line])
                if not clip.size or max(abs(float(clip.min())), abs(float(clip.max()))) < .0001:
                    continue
                try:
                    heard = _heard(decode(clip))
                except Exception:
                    continue
                for change in changes:
                    a = next(s[2] for s in spans if s[1]["start"] == change["start"])
                    b = next(s[3] for s in spans if s[1]["end"] == change["end"])
                    before, candidate = ref[a:b], change["reading"]
                    interval = _word_interval(line, change)
                    muted = clip.copy()
                    if interval:
                        lo, hi = interval
                        muted[max(0, lo-start-120_000)*16//1000:(hi-start+120_000)*16//1000] = 0
                    else:
                        muted[:] = 0
                    vote = _repeat_vote(heard, ref[:a], ref[b:], before, candidate)
                    try:
                        scores = score(clip, muted, ref[:a], ref[b:], before, candidate)
                    except Exception:
                        continue
                    change["evidence"].append(dict(model=model_id, track=track, vote=vote, **scores))
        del decode, score

    for change in report["changes"]:
        interval = _word_interval(by_id[change["id"]], change)
        reason = _decision(change["evidence"], len(tracks)*len(models), interval is not None,
                           normalize_text(change["before"]), change["reading"])
        change.update(strong=reason == "supported", retain=reason in {"original", "homophone"}, reason=reason)
    return report


def check_recording(lines, primary, model_id, original=None, progress=None, *, supplemental=None):
    """Blind transcription first, then paired scoring on installed models only."""
    cache = Path(os.environ.get("KANA_MODEL_DIR", ".local/models")) / "asr"
    model_id = resolve_asr_model(model_id)["id"]
    models = [model_id] + [m["id"] for m in ASR_MODELS
                           if m["id"] != model_id and model_installed(m["id"], cache)]
    tracks = {"original": primary} if original is None else {"vocals": primary, "original": original}
    if original is not None and abs(len(original)-len(primary)) > 800:
        raise ValueError("Original and vocal tracks have different lengths")
    first = _backend(model_id)
    report = check_audio(lines, primary, first[0], lookup=candidate_lookup(lines, supplemental),
                         original=original)

    def backend(identity):
        nonlocal first
        if identity == model_id:
            active, first = first, None
            return active
        return _backend(identity)

    return verify_candidates(report, lines, tracks, models, backend, progress)
