# 参与 seiko 开发

只想用客户端制作视频？请看[安装说明](docs/installation.md)和[五步教程](docs/quickstart.md)。

## 反馈问题

请在 [Issues](https://github.com/yyy144250/seiko-ktv/issues) 搜索相似报告。新问题请写明系统、芯片、seiko 版本和复现步骤。如果是字幕错位，请给出具体时间点、期望时间、歌词来源及对齐选项。可用仓库里的[练习素材](docs/quickstart.md)说明操作步骤。

截图和日志请去掉 API Key、账号、本机用户名和私人文件路径。不要附上无权公开的歌曲、视频或整份项目库。

## 从源码运行

以下每组命令都从仓库根目录开始。使用 Node.js 22.12+、Python 3.12，以及 FFmpeg、FFprobe 和 libass。开发版默认将项目库保存在 `.local/desktop/Projects/`，模型目录见[安装说明](docs/installation.md)。

### macOS Apple Silicon

准备好带 libass 的本机媒体工具。完整音频功能使用与 macOS 发布流程相同的依赖清单。只调试基础界面和注音时，可改用 `requirements-dev.lock`。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -U pip
.venv/bin/python -m pip install -r requirements-audio.lock
cd apps/desktop
npm ci
node node_modules/electron/install.js
npm start
```

### Windows x64

准备 `.local/native/` 下的 `ffmpeg.exe`、`ffprobe.exe`、`libass.dll` 及相关依赖。使用 MSYS2 UCRT64 的构建方法见[发布工作流](.github/workflows/release.yml)。

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -U pip
.venv\Scripts\python.exe -m pip install -e ".[dev,readings,separation,transcription,alignment,lyrics]"
cd apps\desktop
npm ci
node node_modules/electron/install.js
npm start
```

可以用 `KANA_FFMPEG`、`KANA_FFPROBE`、`KANA_LIBASS` 指定本机文件。`npm run dev` 仅启动浏览器界面，使用本地存储、模型和导出功能请运行桌面应用。

## CLI 与 MCP

在仓库根目录可以只读查看操作指南和当前状态。安装版和开发版的项目库默认独立，请先确认目标目录。

```sh
node apps/desktop/cli/seiko.mjs guide
node apps/desktop/cli/seiko.mjs status
node apps/desktop/cli/seiko.mjs review settings --describe
```

示例项目和 MCP 接入见 [AI 操作指南](docs/engineering/agent-control.md)。在 `apps/desktop` 下执行 `npm run mcp` 可启动服务。

## 验证修改

按修改范围选择检查。下面是 macOS 命令，Windows 下将 `.venv/bin/python` 替换为 `.venv\Scripts\python.exe`。

```sh
.venv/bin/python -m pytest -q
.venv/bin/python docs/contracts/validate.py
.venv/bin/python scripts/version.py --check
npm --prefix apps/desktop test
npm --prefix apps/desktop run build
```

提交 PR 时说明原问题、改动和验证结果。涉及界面可附操作前后的截图，涉及识别或时间轴可附[本地评测](docs/engineering/accuracy.md)结果。不要提交本地模型、密钥、缓存和私人项目。

## 代码与文档

| 路径 | 内容 |
| --- | --- |
| `apps/desktop/` | Electron 主进程、React 界面、CLI 与 MCP |
| `engine/kana_engine/` | 日语注音、时间、布局和导出 |
| `scripts/` | 媒体处理、模型、评测与打包 |
| `tests/`、`apps/desktop/tests/` | Python 和桌面端测试 |
| `resources/` | 字体、第三方许可和读音候选 |
| `docs/` | [架构与模块导航](docs/README.md)、契约和验证记录 |

发布时参阅[打包与分发](docs/engineering/release.md)。预发布版的附件名包含版本号。发版成功后核对 [README](README.md) 的下载地址、文件大小和[更新记录](CHANGELOG.md)，更新需要同步的截图。
