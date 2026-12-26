"""Inference only, adapted from qiuqiao/SOFA v1.0.3 (MIT, resources/licenses/SOFA.txt).

The fixed akm_ja_v001 graph uses only the existing desktop audio stack. No
Lightning trainer, imported model code, remote modules or optimizer state needed.
"""
import numpy as np

from .mora import absolute_intervals, baseline, guarded_timing, mora_sequence, particle_readings
from .project import digest
from .sofa_model import SHA256


def _decode(ids, logp, edges):
    """SOFA forced path. Keep two score rows and byte-sized transition distances."""
    edge = np.clip(edges + np.r_[0., edges[:-1]], 0, 1)
    change = np.log(edge + 1e-6).astype('float32')
    stay = np.log(1 - edge + 1e-6).astype('float32')
    frames, states = len(logp), len(ids)
    if frames < np.count_nonzero(ids) or states < 3:
        raise ValueError("音素数量超出可用帧数")
    probs = logp[:, ids]
    score = np.full(states, -np.inf, dtype=np.float32)
    score[:2] = probs[0, :2]
    peak = score.astype('float64')
    path = np.zeros((frames, states), dtype=np.uint8)
    choices = np.full((3, states), -np.inf, dtype=np.float32)
    skip = ids[1:-1] == 0
    silence = ids == 0
    for t in range(1, frames):
        choices[0] = score + probs[t] + stay[t]
        choices[1, 1:] = (score[:-1] + probs[t, :-1] + change[t]) + peak[:-1] * (frames / states)
        choices[2, 2:] = np.where(skip, choices[1, 1:-1], -np.inf)
        path[t] = choices.argmax(0)
        score = choices.max(0)
        peak = np.where(path[t], probs[t], np.maximum(peak, probs[t]))
        peak[silence] = 0

    state = states - (2 if score[-2] > score[-1] else 1)
    if not np.isfinite(score[state]):
        raise ValueError("无法匹配音素序列")
    points = []
    for t in range(frames - 1, -1, -1):
        step = int(path[t, state])
        if step or t == 0:
            points.append((state, t))
            state -= step
    points.reverse()
    delta = np.r_[np.diff(edges), 0.]
    boundaries = [t + np.clip(delta[t] / 2, -.5, .5) for _, t in points] + [frames]
    return [(s, boundaries[i], boundaries[i+1]) for i, (s, _) in enumerate(points) if ids[s]]


class Sofa:
    rate = 44100

    def __init__(self, checkpoint):
        if digest(checkpoint) != SHA256:
            raise ValueError("SOFA 权重校验失败，请重新安装")
        import torch
        import yaml
        from librosa.filters import mel
        import warnings

        torch.set_num_threads(min(4, torch.get_num_threads()))
        data = torch.load(checkpoint, map_location="cpu", weights_only=True)
        self.vocab = yaml.safe_load(data["hyper_parameters"]["vocab_text"])
        self.weights = data["state_dict"]
        self.window = torch.hann_window(1024)
        # The trained filters extend past Nyquist. Preserve the original empty bands.
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message="Empty filters detected.*")
            self.basis = torch.from_numpy(mel(sr=self.rate, n_fft=2048, n_mels=128,
                                              fmin=40, fmax=32000, htk=True))

    def _forward(self, waveform):
        import torch
        from torch.nn import functional as F

        weights = self.weights

        def block(x, name):
            prefix = "backbone." + name + "."
            y = F.conv1d(x.transpose(1, 2), weights[prefix+"block.0.weight"], padding=1)
            y = F.group_norm(y, 16, weights[prefix+"block.1.weight"], weights[prefix+"block.1.bias"])
            y = F.conv1d(F.hardswish(y), weights[prefix+"block.3.weight"], padding=1).transpose(1, 2)
            return F.hardswish(F.layer_norm(x+y, (x.shape[2],), weights[prefix+"out.0.weight"],
                                            weights[prefix+"out.0.bias"]))

        def scale(x, name, up=False):
            prefix = "backbone." + name + ".conv."
            fn = F.conv_transpose1d if up else F.conv1d
            return fn(x.transpose(1, 2), weights[prefix+"weight"], weights[prefix+"bias"], stride=3).transpose(1, 2)

        spectrum = torch.stft(F.pad(waveform[None], (1024, 1024)), 2048, 512, 1024,
                              self.window, center=False, return_complex=True).abs()
        mel = (self.basis @ spectrum).clamp_min(1e-5).log()
        if not torch.isfinite(mel).all() or mel.std() < 1e-5:
            raise ValueError("无有效声音特征")
        x = ((mel - mel.mean()) / mel.std()).repeat_interleave(4, 2).transpose(1, 2)
        x = F.pad(x, (0, 0, 0, -x.shape[1] % (3**7)))
        skips = [block(x, "encoders.0")]
        for i in range(1, 7):
            skips.append(block(scale(skips[-1], f"encoders.{i}.0"), f"encoders.{i}.1"))
        x = scale(block(scale(skips[-1], "bottle_neck.0"), "bottle_neck.1"), "bottle_neck.2", True)
        for i in range(6):
            x = scale(block(x + skips.pop(), f"decoders.{i}.0"), f"decoders.{i}.1", True)
        x = block(x + skips.pop(), "decoders.6")
        return F.linear(x[0, :len(waveform)//128], weights["head.weight"], weights["head.bias"])

    def align(self, audio, line, seq, padding):
        import torch
        start = max(0, round((line["startUs"] - padding) * self.rate / 1e6))
        stop = min(len(audio), round((line["endUs"] + padding) * self.rate / 1e6))
        waveform = torch.from_numpy(audio[start:stop])
        if not self.rate // 4 <= len(waveform) <= self.rate * 30 or len(seq) > 256:
            raise ValueError("单句过长或过短")
        if not waveform.abs().max().item() > 1e-5:
            raise ValueError("没有可用的声音")
        phones = ["SP"]
        for m in seq:
            phones.extend(m.phones)
            phones.append("SP")
        if set(phones) - self.vocab.keys():
            raise ValueError("不支持的音素")
        ids = np.array([self.vocab[p] for p in phones])
        with torch.inference_mode():
            logits = self._forward(waveform)
            mask = torch.ones(logits.shape[1]-2, dtype=torch.bool)
            mask[ids] = False
            logp = (logits[:, 2:] - mask.float()*1e9).log_softmax(-1).numpy()
            edges = ((logits[:, 0].sigmoid() - .1) / .8).clamp(0, 1).numpy()
        path = _decode(ids, logp, edges)
        spans = [(max(0, a)*128/self.rate, b*128/self.rate) for _, a, b in path]
        return absolute_intervals(seq, [phones[i] for i, _, _ in path], spans, start, self.rate, len(waveform))


def compare_crops(sofa, audio, line, tagger, *, pilot=False):
    seq = mora_sequence(line, particle_readings(line["surface"], tagger))
    source, old = baseline(line, seq)
    rows, check, tight = [sofa.align(audio, line, seq, pad) for pad in (180000, 400000, 0)]
    score = None
    if pilot:
        (rows, score), (check, _), (tight, _) = rows, check, tight
    warnings = []
    for i, row in enumerate(rows):
        row["oldStartUs"], row["oldEndUs"] = old[i]
        row["tightStartUs"] = tight[i]["startUs"]
        row["tightEndUs"] = tight[i]["endUs"]
        row["repeatStartUs"] = check[i]["startUs"]
        row["repeatEndUs"] = check[i]["endUs"]
        row["driftUs"] = max(abs(row[k] - check[i][k]) for k in ("startUs", "endUs"))
        if row["driftUs"] > 100000:
            warnings.append("裁剪敏感")
        if row["endUs"] - row["startUs"] < 30000:
            warnings.append("极短音拍")
        if row["endUs"] - row["startUs"] > 3000000:
            warnings.append("超长音拍")
        if i and row["startUs"] - rows[i-1]["endUs"] > 800000:
            warnings.append("长停顿")
    if max(abs(rows[0]["startUs"] - line["startUs"]), abs(rows[-1]["endUs"] - line["endUs"])) > 150000:
        warnings.append("句界差异")
    return {"moras": guarded_timing(rows, line["startUs"], line["endUs"]), "baseline": source, "score": score, "warnings": sorted(set(warnings))}
