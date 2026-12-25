"""本地对照人工确认的参考稿，分别评估听写字符错误率和已知歌词对齐误差。

用法见 docs/engineering/accuracy.md。仅读取 JSON，不调用模型，不输出歌词和歌曲名。
"""
import argparse
import json
from math import ceil
from pathlib import Path
from statistics import median
import unicodedata


def surface(line):
    return "".join(unicodedata.normalize("NFC", line["surface"]).split())


def edits(source, target):
    """字符级 Levenshtein 距离，忽略分行差异，保留重复句。"""
    row = list(range(len(target) + 1))
    for i, a in enumerate(source, 1):
        previous, row = row, [i]
        for j, b in enumerate(target, 1):
            row.append(min(row[-1] + 1, previous[j] + 1, previous[j - 1] + (a != b)))
    return row[-1]


def reference_lines(data):
    if isinstance(data, dict):
        review = data.get("review", data)
        if not isinstance(review, dict):
            raise ValueError("参考项目没有校对稿")
        if "generation" in data and (data.get("generation") or {}).get("id") != review.get("generationId"):
            raise ValueError("校对稿与当前生成记录不匹配")
        data = review.get("lines")
    if not isinstance(data, list) or not data or not all(
        line.get("confirmed") is True and surface(line) for line in data
    ):
        raise ValueError("参考稿需要非空、逐句人工确认的歌词")
    return data


def valid_range(line, previous_end):
    start, end = line.get("startUs"), line.get("endUs")
    return (type(start) is int and type(end) is int and previous_end <= start < end
            and not {"invalid-time-range", "overlapping-time-range"}.intersection(line.get("issues", [])))


def timing_metrics(reference, candidates):
    # 不根据文本找“最相似的句子”，否则重复副歌错位时会掩盖错误。
    if [surface(line) for line in reference] != [surface(line) for line in candidates]:
        raise ValueError("对齐评测需要同一版本、相同分行与顺序的已知歌词，请将听写结果单独用 --asr 评测")
    start_errors, end_errors = [], []
    previous_ref = previous_pred = within = 0
    for ref, pred in zip(reference, candidates, strict=True):
        if not valid_range(ref, previous_ref):
            raise ValueError("人工参考时间缺失、重叠或无效")
        previous_ref = ref["endUs"]
        if not valid_range(pred, previous_pred):
            continue
        previous_pred = pred["endUs"]
        start = abs(pred["startUs"] - ref["startUs"]) / 1000
        end = abs(pred["endUs"] - ref["endUs"]) / 1000
        start_errors.append(start)
        end_errors.append(end)
        within += max(start, end) <= 500

    def summary(values):
        if not values:
            return None
        return {"medianMs": median(values), "p95Ms": sorted(values)[ceil(0.95 * len(values)) - 1]}

    return {"lines": len(reference), "validLines": len(start_errors),
            "coverage": len(start_errors) / len(reference), "bothWithin500ms": within / len(reference),
            "start": summary(start_errors), "end": summary(end_errors)}


def evaluate(reference, asr=None, alignment=None):
    lines = reference_lines(reference)
    result = {}
    if asr is not None:
        truth = "".join(map(surface, lines))
        distance = edits(truth, "".join(map(surface, asr)))
        result["asr"] = {"referenceCharacters": len(truth), "edits": distance, "cer": distance / len(truth)}
    if alignment is not None:
        result["alignment"] = timing_metrics(lines, alignment)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", required=True, type=Path, help="人工确认的项目、校对稿或行数组")
    parser.add_argument("--asr", type=Path, help="transcribe_local.py 产出的 candidates.json")
    parser.add_argument("--alignment", type=Path, help="align_local.py 产出的 candidates.json")
    args = parser.parse_args()
    if not args.asr and not args.alignment:
        parser.error("请指定 --asr 或 --alignment")

    def load(path):
        if path is None:
            return None
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if path != args.reference and not isinstance(data, list):
            raise ValueError("请指定 candidates.json 行数组")
        return data

    try:
        print(json.dumps(evaluate(load(args.reference), load(args.asr), load(args.alignment)), indent=2))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.error(f"无法评测，请检查输入文件和字段。{error}")


if __name__ == "__main__":
    main()
