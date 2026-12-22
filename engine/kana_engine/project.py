import hashlib
import json
import unicodedata
from pathlib import Path

import regex
from jsonschema import Draft202012Validator, FormatChecker

from .errors import EngineError
from .runtime import resource_root


def digest(path, on_progress=None):
    path = Path(path)
    size = path.stat().st_size
    done = 0
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
            done += len(chunk)
            if on_progress:
                on_progress(1 if size <= 0 else min(1, done / size))
    if on_progress and size <= 0:
        on_progress(1)
    return h.hexdigest()


def validate(project, *, for_export=False):
    schema = json.loads((resource_root() / "docs/contracts/project.schema.json").read_text())
    errors = list(Draft202012Validator(schema, format_checker=FormatChecker()).iter_errors(project))
    if errors:
        raise EngineError("INPUT_INVALID", errors[0].message)
    assets = {a["id"]: a for a in project["assets"]}
    lines = {line["id"]: line for line in project["lines"]}
    ids = [a["id"] for a in project["assets"]] + [l["id"] for l in project["lines"]]
    ids += [r["id"] for l in project["lines"] for r in l["readings"]]
    ids += [c["id"] for c in project["cues"]]
    if len(ids) != len(set(ids)):
        raise EngineError("INPUT_INVALID", "Duplicate entity ID")
    if len({l["order"] for l in lines.values()}) != len(lines):
        raise EngineError("INPUT_INVALID", "Duplicate lyric order")
    for line in lines.values():
        text = line["surface"]
        if unicodedata.normalize("NFC", text) != text:
            raise EngineError("INPUT_INVALID", "Lyric text must be NFC normalized")
        boundaries = {0, *(m.end() for m in regex.finditer(r"\X", text))}
        end = 0
        for reading in sorted(line["readings"], key=lambda r: r["start"]):
            a, b = reading["start"], reading["end"]
            if not (end <= a < b <= len(text) and a in boundaries and b in boundaries):
                raise EngineError("INPUT_INVALID", "Overlapping, invalid or split-grapheme reading range")
            if "\n" in text[a:b] or not regex.fullmatch(r"[\p{Hiragana}\u3099\u309Aー ・]+", reading["reading"]):
                raise EngineError("INPUT_INVALID", "Reading must be hiragana and cannot cross a line break")
            end = b
    seen = set()
    duration = project["media"]["durationUs"] if project["media"] else 0
    for cue in project["cues"]:
        if cue["lineId"] not in lines or cue["lineId"] in seen:
            raise EngineError("INPUT_INVALID", "Missing or duplicate Cue line reference")
        if not (0 <= cue["startUs"] < cue["endUs"] <= duration):
            raise EngineError("INPUT_INVALID", "Cue outside project timeline")
        seen.add(cue["lineId"])
    refs = []
    if project["media"]:
        refs.append((project["media"]["videoAssetId"], {"source-video"}))
    if project["style"]:
        refs.append((project["style"]["fontAssetId"], {"font"}))
        s = project["style"]
        if 2 * s["safeMarginXPx"] >= s["canvasWidth"] or 2 * s["safeMarginYPx"] >= s["canvasHeight"]:
            raise EngineError("INPUT_INVALID", "Subtitle margins leave no usable canvas")
    if project["exportPreferences"]["audioAssetId"]:
        refs.append((project["exportPreferences"]["audioAssetId"], {"source-video", "source-audio", "instrumental", "vocals"}))
    for identity, roles in refs:
        if identity not in assets or assets[identity]["role"] not in roles:
            raise EngineError("INPUT_INVALID", f"Invalid asset reference: {identity}")
    for source in [l["source"] for l in lines.values()] + [r["source"] for l in lines.values() for r in l["readings"]] + [c["source"] for c in project["cues"]]:
        if source["assetId"] and source["assetId"] not in assets:
            raise EngineError("INPUT_INVALID", "Missing source asset")
    if for_export:
        if not project["media"] or not project["style"] or not lines or not project["exportPreferences"]["audioAssetId"]:
            raise EngineError("INPUT_INCOMPLETE", "Media, font, lyrics and selected audio are required")
        if set(lines) != seen:
            raise EngineError("INPUT_INCOMPLETE", "Every lyric line needs a Cue")
        last = 0
        for cue in sorted(project["cues"], key=lambda c: c["startUs"]):
            # Check the same centisecond quantization used by ASS export.
            start, end = quantized_range(cue)
            if start < last:
                raise EngineError("INPUT_INVALID", "Cues overlap after ASS time quantization")
            last = end
    return project


def quantized_range(cue):
    start = (cue["startUs"] + 5000) // 10000
    return start, max(start + 1, (cue["endUs"] + 5000) // 10000)


def resolve_asset(project_path, asset):
    root = Path(project_path).resolve().parent
    location = asset["location"]
    path = Path(location["path"])
    resolved = (root / path).resolve() if location["kind"] == "project-relative" else path.resolve()
    if location["kind"] == "project-relative" and not resolved.is_relative_to(root):
        raise EngineError("PATH_INVALID", "Asset escapes the project directory")
    if not resolved.is_file() or resolved.stat().st_size != asset["byteSize"] or digest(resolved) != asset["sha256"]:
        raise EngineError("ASSET_CHANGED", f"Missing or changed asset: {asset['id']}")
    return resolved
