"""打包桌面 worker 的 allowlist 入口。

命令：开发态由 Electron 间接通过 `.venv` 里的 `python scripts/<task>.py` 调用各个任务脚本；
打包后同一套任务名改为 `seiko-worker <task>.py ...`（Windows 为 `seiko-worker.exe`）。
本文件本身不是用户直接敲的命令，而是 PyInstaller 把桌面 worker 打成单一可执行文件时的入口
（见 `scripts/build_engine.py --desktop`）。

调用方：
- 打包流水线：`build_engine.py --desktop` 以本文件为 PyInstaller 入口，产出 `dist/seiko-worker/`。
- 打包后的 Electron：`python-runner.mjs` 发现 `seiko-worker` 存在时，spawn 该可执行文件，
  并把原来的脚本名（如 `inspect_media.py`）作为第一个参数传入。
- 开发者：一般不直接跑本文件；开发态 Electron 走仓库 `.venv` + `scripts/*.py`。

输入：`sys.argv[1]` 必须是 allowlist 里的任务文件名，其后参数原样交给对应模块的 `main()`。
输出：各任务自己的 stdout/stderr；未知任务或未捕获异常时，stderr 打印
`{"userError": "..."}` 并以退出码 1 结束。

网络：本入口本身不联网。是否联网取决于被分发到的任务
（例如 `manage_models.py install`、`lyrics_source.py` 需要网络；
`separate_local.py --local-only` 会主动禁止网络）。

为什么打包后的 Electron 启动这个可执行文件，而不是 `python scripts/*.py`：
终端用户机器上没有仓库 `.venv`，也不应被要求安装 Python。PyInstaller 把解释器、
第三方库和原生依赖打进 `seiko-worker` 目录；Electron 只负责按任务名 spawn 这一个入口。
开发态仍跑 `scripts/*.py`，因为那时仓库和虚拟环境都在，改脚本不必重新打包。

allowlist（允许名单）的作用：打包后的 worker 是一个通用可执行文件。如果它接受任意
脚本路径，渲染进程或被篡改的参数就可能让它执行未审核的代码。因此这里只登记桌面流程
真正需要的任务模块，用文件名做键；不在名单里的名字一律拒绝。名单与
`python-runner.mjs` 传入的 `script` 字符串保持一致（含 `.py` 后缀），这样开发态和
打包态可以用同一套调用约定。

Python 语法（本文件首次说明）：
- 模块顶部的三引号字符串是 module docstring，描述这个文件做什么。
- `if __name__ == '__main__'`：只有把本文件当作脚本直接运行时才执行；被 import 时不执行。
- `sys.argv` 是命令行参数列表，`sys.argv[0]` 是程序名，后面是用户参数。
- dict 字面量 `{key: value}` 把任务文件名映射到对应模块的 `main` 函数。
"""
import sys
# PyTorch/ONNX may spawn a resource tracker; let PyInstaller's runtime hook
# handle those internal invocations before the task allowlist parses argv.
# 补充：PyInstaller 冻结后的进程有时会用特殊 argv 再次拉起自己（例如 multiprocessing
# 的 resource tracker）。这些内部调用的第一个参数不是任务名。必须先让
# freeze_support() 处理它们，再解析 allowlist，否则内部子进程会被误判为
# Unknown desktop worker task。
if __name__=='__main__':
    import multiprocessing
    # freeze_support()：在 Windows 等平台上，冻结后的可执行文件用 spawn 创建子进程时
    # 需要这一步，否则子进程会重新执行入口脚本而不是目标函数。
    multiprocessing.freeze_support()
# 这些 import 会加载各任务模块。即使某个任务用不到全部依赖，PyInstaller 也会顺着
# import 图把桌面 worker 需要的包收进 onedir 产物。
import inspect_media, generate_readings, prepare_audio, separate_local
import transcribe_local, align_local, export_review, refine_line, lyrics_source, manage_models
import import_instrumental, align_mora, check_mlx

# TASKS：allowlist。键是 Electron 传入的脚本文件名，值是该模块的 main 函数。
# 未列入的脚本（如 import_audio_lyrics.py、validate_s0.py）不能通过打包 worker 调用。
TASKS={module.__name__+'.py':module.main for module in (
    inspect_media,generate_readings,prepare_audio,separate_local,transcribe_local,
    align_local,export_review,refine_line,lyrics_source,manage_models,import_instrumental,align_mora,check_mlx)}

if __name__=='__main__':
    try:
        # 至少要有任务名；任务名必须落在 TASKS 里。
        if len(sys.argv)<2 or sys.argv[1] not in TASKS:raise ValueError('Unknown desktop worker task')
        # pop(1) 去掉任务名，让后续模块看到的 sys.argv 与「直接运行该脚本」时一致：
        # argv[0] 变成任务文件名，其余仍是该任务自己的参数。
        name=sys.argv.pop(1);sys.argv[0]=name
        TASKS[name]()
    except Exception as error:
        import json
        # 把异常收成短 JSON 写到 stderr，避免把完整 traceback 暴露给桌面 UI。
        # ensure_ascii=False 保留中文，不转成 \uXXXX。
        print(json.dumps({'userError':str(error)[:400]},ensure_ascii=False),file=sys.stderr)
        sys.exit(1)
