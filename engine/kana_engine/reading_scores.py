"""Compare two kana hypotheses on the same line, with and without the target audio."""
import math


def _differences(old, new):
    # Mean per token, in nats. Positive means the new reading is preferred.
    margin = new[0] - old[0]
    gain = margin - (new[1] - old[1])
    if not all(math.isfinite(value) for value in (margin, gain, new[0])):
        raise ValueError("Non-finite pronunciation score")
    return {"margin": round(margin, 3), "gain": round(gain, 3), "candidateLogp": round(new[0], 3)}


def mlx_score(path, tokenizer, audio, muted, left, right, before, candidate):
    import mlx.core as mx
    from mlx_whisper.audio import log_mel_spectrogram, N_FRAMES, N_SAMPLES
    from mlx_whisper.transcribe import ModelHolder

    model = ModelHolder.get_model(str(path), mx.float16)
    mel = [log_mel_spectrogram(x, n_mels=model.dims.n_mels, padding=N_SAMPLES)[:N_FRAMES]
           for x in (audio, muted)]
    features = model.embed_audio(mx.stack(mel).astype(mx.float16))
    # Tokenize the three parts separately so a change cannot retokenize the prefix.
    prefix = list(tokenizer.sot_sequence_including_notimestamps) + tokenizer.encode(left)
    suffix = tokenizer.encode(right[:2])

    def score(word):
        tokens = tokenizer.encode(word) + suffix
        ids = mx.array([prefix + tokens[:-1]] * 2)
        logits = model.logits(ids, features)[:, len(prefix)-1:, :].astype(mx.float32)
        chosen = logits[:, mx.arange(len(tokens)), mx.array(tokens)]
        return (chosen - mx.logsumexp(logits, axis=-1)).mean(axis=-1).tolist()

    return _differences(score(before), score(candidate))


def faster_score(model, audio, muted, left, right, before, candidate):
    from faster_whisper.tokenizer import Tokenizer

    tokenizer = Tokenizer(model.hf_tokenizer, multilingual=True, language="ja", task="transcribe")
    prefix = tokenizer.encode(left)
    suffix = tokenizer.encode(right[:2])
    scores = [[], []]
    for clip in (audio, muted):
        features = model.feature_extractor(clip)
        encoded = model.encode(features[:, :model.feature_extractor.nb_max_frames])
        frames = round(len(clip) / model.feature_extractor.hop_length)
        for values, word in zip(scores, (before, candidate)):
            tokens = prefix + tokenizer.encode(word) + suffix
            result = model.model.align(encoded, tokenizer.sot_sequence, [tokens], frames, median_filter_width=1)
            probs = result[0].text_token_probs[len(prefix):]
            if not probs or len(probs) != len(tokens)-len(prefix):
                raise ValueError("Missing token probabilities")
            values.append(sum(math.log(max(float(p), 1e-12)) for p in probs) / len(probs))
    return _differences(*scores)
