"""Project-local cache of raw, unshifted Whisper output. No user lyrics in the key."""
from hashlib import sha256
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile


def _digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(encoded.encode()).hexdigest()


def cache_identity(video_hash, audio_hash, model, revision, files, runtime, options, trim):
    if not all(re.fullmatch("[a-f0-9]{64}", value) for value in (video_hash, audio_hash)):
        raise ValueError("Expected video and audio SHA-256")
    return {"format": 1, "videoSha256": video_hash, "audioSha256": audio_hash,
            "model": model, "revision": revision, "modelFiles": files,
            "backend": {key: runtime.get(key) for key in
                        ("provider", "providerVersion", "mlxVersion", "device", "computeType")},
            "options": options, "sampleRate": 16000, "trim": trim}


def cached_transcription(directory, identity, transcribe):
    """A failed cache read/write never blocks local inference. Don't cache a CUDA fallback."""
    key = _digest(identity)
    target = directory / f"{key}.json"
    report = {"key": key, "hit": False}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        result = data["result"]
        if (data["identity"] == identity and data["checksum"] == _digest(result)
                and isinstance(result, dict) and isinstance(result.get("segments"), list)):
            return result, {**report, "hit": True}
    except (OSError, ValueError, KeyError, TypeError):
        pass

    result = transcribe()
    if result.get("device", {}).get("device", identity["backend"]["device"]) != identity["backend"]["device"]:
        return result, {**report, "skipped": "device-changed"}
    temporary = None
    try:
        directory.mkdir(parents=True, exist_ok=True)
        payload = {"identity": identity, "result": result, "checksum": _digest(result)}
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(payload, stream, ensure_ascii=False)
        temporary.replace(target)
    except (OSError, TypeError, ValueError) as error:
        report["writeError"] = type(error).__name__
        if temporary:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
    return result, report
