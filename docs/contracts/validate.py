"""Validate documentation links and design contracts, without media or models.

Requires requirements.txt beside this file. This is documentation validation,
not the future application's complete domain or IO validator.

校验文档链接和设计契约，不读取媒体或模型。需要本目录旁的
requirements.txt。这是文档校验，不是未来应用的完整领域或 IO 校验器。

调用方式：在仓库根执行
`/Users/yyuanzhang/codes/seiko-ktv/.venv/bin/python docs/contracts/validate.py`
（或 README 中的 `.venv/bin/python docs/contracts/validate.py`）。
Electron 和 `scripts/*.py` 不调用本文件；引擎运行时校验在
`kana_engine.project.validate`。

给 Go/Node 读者的概念：
- `pathlib.Path(__file__).resolve().parent`：本脚本所在目录。
- `copy.deepcopy`：深拷贝，改副本不会影响原示例 JSON。
- `os.walk`：递归遍历目录；改写 `children[:]` 可跳过排除目录。
- `if __name__ == "__main__":`：仅直接运行本文件时执行 `main()`。
"""

import copy
import json
import os
import re
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker


CONTRACTS = Path(__file__).resolve().parent
ROOT = CONTRACTS.parents[1]


def load(path):
    """读取 UTF-8 JSON 文件并解析为 Python 对象。

    输入：path，`pathlib.Path`。
    输出：解析后的 dict 或 list。
    失败：文件缺失或 JSON 非法时由 pathlib / json 抛出。
    """
    return json.loads(path.read_text(encoding="utf-8"))


def check(condition, message):
    """断言条件为真，否则抛出带说明的 ValueError。

    输入：condition 为任意值，按真值判断；message 为失败说明。
    输出：无。
    失败：condition 为假时抛 `ValueError(message)`。
    """
    if not condition:
        raise ValueError(message)


def check_project_example(project):
    """Cross-field checks for the supplied example; no filesystem IO claims.

    对示例工程做跨字段检查；不声称做过文件系统 IO。

    输入：project，已通过 Schema 的示例工程 dict。时间字段为微秒。
    输出：无。
    失败：重复 ID、缺失引用、读音区间非法、Cue 越界或一行多个 Cue 时抛
    `ValueError`。
    """
    assets = {asset["id"]: asset for asset in project["assets"]}
    lines = {line["id"]: line for line in project["lines"]}
    check(len(assets) == len(project["assets"]), "Duplicate asset IDs")
    check(len(lines) == len(project["lines"]), "Duplicate line IDs")
    check(project["media"]["videoAssetId"] in assets, "Missing video asset")
    check(project["style"]["fontAssetId"] in assets, "Missing font asset")
    check(project["exportPreferences"]["audioAssetId"] in assets, "Missing export audio asset")
    check(len({line["order"] for line in lines.values()}) == len(lines), "Duplicate line order")
    cue_lines = set()
    for line in lines.values():
        previous_end = 0
        for reading in sorted(line["readings"], key=lambda item: item["start"]):
            check(previous_end <= reading["start"] < reading["end"] <= len(line["surface"]), "Invalid reading range")
            check("\n" not in line["surface"][reading["start"]:reading["end"]], "Reading crosses line break")
            previous_end = reading["end"]
    for cue in project["cues"]:
        check(cue["lineId"] in lines, "Cue references missing line")
        check(cue["lineId"] not in cue_lines, "More than one Cue per line")
        check(0 <= cue["startUs"] < cue["endUs"] <= project["media"]["durationUs"], "Invalid Cue range")
        cue_lines.add(cue["lineId"])


def main():
    """运行契约校验：Schema、示例、拒绝用例、本地 Markdown 链接。

    输入：无。读取 `docs/contracts/` 下的 schema、examples，以及仓库内
    Markdown 文件。
    输出：无。每项通过时向 stdout 打印 `PASS ...`。最后声明未测试模型、
    媒体质量、字素合规、文件系统授权或应用行为。
    失败：Schema 非法、示例不通过、非法用例被接受、或存在断开的本地链接
    时抛出异常，进程以非零状态结束。
    """
    validators = {}
    for name in ("project", "worker-message"):
        schema = load(CONTRACTS / f"{name}.schema.json")
        Draft202012Validator.check_schema(schema)
        validators[name] = Draft202012Validator(schema, format_checker=FormatChecker())
        print(f"PASS schema: {name}")

    for fixture, schema_name in (("project", "project"), ("job-start", "worker-message"), ("job-completed", "worker-message")):
        validators[schema_name].validate(load(CONTRACTS / "examples" / f"{fixture}.json"))
        print(f"PASS example: {fixture}")

    project = load(CONTRACTS / "examples" / "project.json")
    check_project_example(project)
    print("PASS example references, times and code point ranges")

    empty = copy.deepcopy(project)
    empty.update(media=None, style=None, assets=[], lines=[], cues=[])
    empty["exportPreferences"]["audioAssetId"] = None
    validators["project"].validate(empty)
    print("PASS empty-project lifecycle structure")

    invalid_cases = []
    invalid = copy.deepcopy(project)
    invalid["cues"][0]["startUs"] = -1
    invalid_cases.append(("negative time", "project", invalid))
    invalid = copy.deepcopy(project)
    invalid["assets"][0]["location"]["path"] = "../escape"
    invalid_cases.append(("relative path traversal", "project", invalid))
    invalid = copy.deepcopy(project)
    invalid["assets"][0]["location"]["path"] = "..\\escape"
    invalid_cases.append(("windows relative path traversal", "project", invalid))
    windows = copy.deepcopy(project)
    windows["assets"][0]["location"] = {"kind": "external", "path": r"D:\media\song.mp4"}
    validators["project"].validate(windows)
    print("PASS windows drive-letter external path")
    windows["assets"][0]["location"]["path"] = "D:/media/song.mp4"
    validators["project"].validate(windows)
    print("PASS windows slash external path")
    start = load(CONTRACTS / "examples" / "job-start.json")
    invalid = copy.deepcopy(start)
    invalid["protocolVersion"] = 2
    invalid_cases.append(("wrong protocol", "worker-message", invalid))
    invalid = copy.deepcopy(start)
    invalid["unexpected"] = True
    invalid_cases.append(("unknown field", "worker-message", invalid))
    invalid_cases.append(("progress out of range", "worker-message", {
        "protocolVersion": 1, "type": "job.progress", "jobId": "j", "attemptId": "a",
        "seq": 1, "phase": "loading", "fraction": 1.1, "message": "",
    }))
    for label, name, invalid in invalid_cases:
        check(bool(list(validators[name].iter_errors(invalid))), f"Invalid case unexpectedly accepted: {label}")
        print(f"PASS rejection: {label}")

    broken = []
    # Validate maintained project documentation, not vendored package READMEs
    # or local model/build caches whose relative links target upstream repos.
    # 只校验本仓库维护的文档，跳过第三方 README 和本地模型/构建缓存。
    excluded = {".git", ".local", ".venv", "outputs", "build", "dist", "node_modules", "__pycache__"}
    markdown_files = []
    for directory, children, files in os.walk(ROOT):
        children[:] = [name for name in children if name not in excluded]
        markdown_files.extend(Path(directory) / name for name in files if name.endswith(".md"))
    for file in markdown_files:
        for target in re.findall(r"\[[^\]]*\]\(([^)]+)\)", file.read_text(encoding="utf-8")):
            if "://" in target or target.startswith("#"):
                continue
            if not (file.parent / target.split("#")[0]).exists():
                broken.append(f"{file.relative_to(ROOT)} -> {target}")
    check(not broken, "Broken local links: " + "; ".join(broken))
    print("PASS local Markdown file links")
    print("No model, media quality, grapheme conformance, filesystem authorization or application behavior was tested.")


if __name__ == "__main__":
    main()
