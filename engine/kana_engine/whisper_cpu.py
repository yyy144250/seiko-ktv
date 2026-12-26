"""Run the two supported Apple Silicon Whisper checkpoints without importing MLX."""
import json
from pathlib import Path

from .reading_scores import _differences


def _weights(root):
    import torch
    safe = root / "weights.safetensors"
    if safe.is_file():
        from safetensors import safe_open
        with safe_open(str(safe), framework="pt", device="cpu") as data:
            for key in data.keys():
                yield key, data.get_tensor(key)
    else:
        import numpy as np
        with np.load(root / "weights.npz", allow_pickle=False) as data:
            for key in data.files:
                yield key, torch.from_numpy(data[key])


def load_cpu(path):
    import torch
    from whisper.model import ModelDimensions, Whisper

    root = Path(path)
    torch.set_num_threads(min(4, torch.get_num_threads()))
    config = json.loads((root / "config.json").read_text(encoding="utf8"))
    config.pop("model_type", None)
    dims = ModelDimensions(**config)
    model = Whisper(dims).eval()
    # Stream tensors into CPU memory. Leave the deterministic sinusoid buffer
    # created by Whisper in place, and restore the checkpoint's timing heads.
    pending = model.state_dict()
    pending.pop("encoder.positional_embedding")
    with torch.no_grad():
        for key, value in _weights(root):
            if key == "alignment_heads":
                mask = torch.zeros((dims.n_text_layer, dims.n_text_head), dtype=torch.bool)
                mask[value[:, 0].long(), value[:, 1].long()] = True
                model.alignment_heads = mask.to_sparse()
                continue
            name = key.replace(".mlp1.", ".mlp.0.").replace(".mlp2.", ".mlp.2.")
            if name in ("encoder.conv1.weight", "encoder.conv2.weight"):
                value = value.transpose(1, 2)
            target = pending.pop(name, None)
            if target is None or value.shape != target.shape:
                raise ValueError("Whisper 权重格式不兼容")
            target.copy_(value)
    if pending:
        raise ValueError("Whisper 权重不完整")
    return model


def cpu_score(model, tokenizer, audio, muted, left, right, before, candidate):
    import torch
    from whisper.audio import log_mel_spectrogram, pad_or_trim

    prefix = list(tokenizer.sot_sequence_including_notimestamps) + tokenizer.encode(left)
    suffix = tokenizer.encode(right[:2])
    with torch.inference_mode():
        mel = [log_mel_spectrogram(pad_or_trim(x), n_mels=model.dims.n_mels) for x in (audio, muted)]
        features = model.embed_audio(torch.stack(mel))

        def score(word):
            tokens = tokenizer.encode(word) + suffix
            ids = torch.tensor([prefix + tokens[:-1]] * 2)
            logits = model.logits(ids, features)[:, len(prefix)-1:, :]
            return logits.log_softmax(-1)[:, torch.arange(len(tokens)), tokens].mean(-1).tolist()

        return _differences(score(before), score(candidate))
