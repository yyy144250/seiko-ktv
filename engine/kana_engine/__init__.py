"""Kana Studio 的本地处理引擎包入口。

本包提供媒体探测、歌词、对齐、排版、ASS 字幕和导出等能力。Electron 桌面端
不直接 import 本包：开发态由 `apps/desktop/electron/python-runner.mjs` 用
`.venv` 里的 Python 启动 `scripts/*.py`；打包后则启动 `seiko-worker`，由
`scripts/desktop_worker.py` 按白名单调用同一批脚本。这些脚本再
`from kana_engine...` 调用本包。命令行入口是 `python -m kana_engine.cli`
或 `scripts/engine_entry.py`。

给 Go/Node 读者的概念：
- 模块顶部的三引号字符串叫 docstring（文档字符串），相当于包/函数的正式说明，
  可用 `help()` 或 `__doc__` 读取。它必须是该作用域的第一条语句。
- `__version__` 是包的版本号。`scripts/version.py` 会按行首
  `__version__ = "..."` 同步 VERSION 文件，因此这一行必须保持独立。
"""

__version__ = "0.10.0"
