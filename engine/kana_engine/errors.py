"""引擎统一异常类型。

业务失败（素材不支持、布局溢出、进程超时等）都抛 `EngineError`，并带一个
稳定的 `code` 字符串。Electron 通过 `python-runner.mjs` 启动的
`scripts/*.py` 以及 `kana_engine.cli` 捕获该异常后，把 `code` 和
`message` 写成 JSON 给桌面端；测试也按 `code` 断言失败原因。

给 Go/Node 读者的概念：
- Python 用 `class` 定义类型。这里 `EngineError(Exception)` 表示继承内置
  异常 `Exception`，类似 Go 的自定义 error 或 Node 的 `class extends Error`。
- `super().__init__(message)` 调用父类构造函数，把人类可读说明存进异常对象。
- `self` 是实例本身，相当于 Go 的 receiver 或 JS 的 `this`。
"""


class EngineError(Exception):
    """带稳定错误码的引擎异常。

    输入：
    - code：机器可读错误码，例如 `MEDIA_UNSUPPORTED`、`LAYOUT_OVERFLOW`。
    - message：给日志和 CLI JSON 用的说明文字。
    输出：无。构造后 `str(exc)` 为 message，`exc.code` 为错误码。
    失败：本构造函数本身不校验 code；调用方负责使用约定过的错误码。
    """

    def __init__(self, code, message):
        """构造带错误码的异常。

        输入：code 为机器可读错误码；message 为说明文字。
        输出：无。构造后 `str(self)` 为 message，`self.code` 为错误码。
        失败：本构造函数不校验 code。
        """
        super().__init__(message)
        self.code = code
