"""命令行引擎 `kana-engine` 的 PyInstaller 入口。

命令：开发态安装后可用 `.venv/bin/kana-engine ...`（实现位于 `kana_engine.cli`）；
本文件是打包该 CLI 时的脚本入口。`scripts/build_engine.py` 在未加 `--desktop` 时，
以本文件为 PyInstaller 入口，产出 `dist/kana-engine/`。

调用方：
- 打包流水线：本地开发用引擎包（`build_engine.py` 默认模式，不是桌面 worker）。
- 开发者：验证冻结后的 CLI 是否仍能 inspect / export 等。
- Electron 桌面应用不调用本入口；桌面任务走 `desktop_worker.py`。

输入/输出：全部转交给 `kana_engine.cli.main()`，与直接运行 CLI 相同。
网络：本文件不联网；具体子命令是否访问网络由 CLI 实现决定。

Python 语法（本文件首次说明）：
- `from kana_engine.cli import main`：从包里导入名为 `main` 的函数。
- `raise SystemExit(main())`：用 `main()` 的返回值作为进程退出码；返回 0 表示成功。
- `if __name__ == "__main__"`：仅在本文件被当作脚本执行时进入，被 import 时不跑 CLI。
"""
from kana_engine.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
