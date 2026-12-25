# seiko

把本地日语 MV 做成带平假名注音的 KTV 视频。保留原画面，选择原声或伴奏，跟着逐渐变色的字幕练唱。

[下载安装包](https://github.com/yyy144250/seiko-ktv/releases) · [使用流程](#使用流程) · [校对和字幕](#校对和字幕) · [从源码运行](#从源码运行)

![逐句校对界面，左侧预览双句字幕和渐进变色，右侧编辑歌词、读音与演唱时间](docs/screenshots/review.png)

*本页截图均使用 v0.6.0 界面和示例数据，视频背景为演示画面。*

## 下载

当前源码为 **[v0.8.0](docs/releases/v0.8.0.md)**。请在 [GitHub Releases](https://github.com/yyy144250/seiko-ktv/releases) 中选择对应版本和平台的安装包。

- macOS Apple Silicon 可选 DMG 或 ZIP。
- Windows x64 请下载 ZIP，解压后运行 `seiko.exe`。

开发预览版的 macOS 应用使用 ad-hoc 签名，未经 Apple 公证。Windows 包未签名。升级前请备份项目库和外部素材。上一版见 [v0.7.0](https://github.com/yyy144250/seiko-ktv/releases/tag/v0.7.0)。

## v0.8.0 的使用变化

- 生成前会检查所需模型。缺少模型时可前往设置安装，也可以改用原声或手动校时。导入匹配的时间轴并保留原声，无需安装对齐和分离模型。
- 在项目库再次点击「批量生成未完成项目」可重试失败、取消和中断的任务。展开结果可以查看每首歌的失败或跳过原因。
- 项目从备份恢复后，请先核对最近的修改。重新生成失败时，如果生成页显示「恢复上一版」，可找回之前的结果和校对稿。
- 导出 MP4 会同时生成同名 ASS 和布局 JSON。任一文件重名时请另选名称。使用 v0.7.0 时建议导出到空文件夹，以免覆盖手工编辑的字幕。

## 使用流程

**导入 MV → 准备歌词 → 生成字幕与伴奏 → 校对预览 → 导出视频**

### 1. 导入 MV

在「我的项目」中新建项目，选择本地视频。空白项目支持一次选择多支 MV，每支单独建项。可以按歌手建文件夹归档，原视频移动后也能重新定位。

### 2. 准备歌词

| 手头的素材 | 操作 |
| --- | --- |
| 纯文本歌词 | 粘贴或导入 TXT，每句一行，段落之间留空行。 |
| SRT、LRC 或 ASS 字幕 | 导入后保留正文即可沿用时间轴。修改正文后需要重新对齐。 |
| 只有 MV | 从音轨听写，或按歌名搜索 UtaTen、J-Lyric。核对候选歌词，尤其留意重复的副歌。 |

![准备歌词页面，可填写歌名、选择歌词来源并逐行编辑正文](docs/screenshots/lyrics.png)

### 3. 生成字幕与伴奏

生成平假名注音，为没有时间轴的歌词对齐演唱时间。想跟唱时可以分离人声，已有伴奏时直接导入即可。选择保留原声也能跳过分离。

### 4. 校对预览

对照原声和波形逐句试听，检查汉字读音和开唱时间。可以拖动字幕块调整时间，拆句、合句或删除多余的行，也能对照另一版歌词。修改后先保存，再检查成片排版。

### 5. 导出视频

确认字幕样式和输出音轨，导出带字幕的 MP4。需要继续编辑时，可单独导出 ASS 或 SRT。有伴奏时也可以另存为 WAV。

![导出页面，确认字幕样式、音轨和输出格式](docs/screenshots/export.png)

## 校对和字幕

在预览画面下方选择上方或括号注音，调整字号、颜色、位置和画面宽高，也可以显示罗马字和译文。

- **左右双句**：上一句在左、下一句在右并略低。单句也可以改成单独一行。
- **倒计时圆点**：单独占一行，出现时歌词已经在画面上。只用于第一句，以及新段落或间隔至少 4 秒后的第一句。
- **渐进变色**：默认开启。按句内文字组均分时长，不是逐字听写结果。
- **字幕提前出现**：默认提前 0.3 秒，结束时间不变。
- **画面宽高**：默认跟随原视频。也可选 16:9、9:16、1:1、4:3，或自定义 480–3840 的偶数像素。原画面等比放入，空余留边，时长不变。

点击波形可跳到对应位置。离开输入框后，按 `空格` 播放或暂停，`↑` / `↓` 切句，`I` / `O` 标记当前句的起点和终点。

## 从源码运行

Mac 开发需要 Apple Silicon、Node.js 22.12+、Python 3.12，以及带 libass 的 FFmpeg / FFprobe。Windows 开发需要 x64、同样的 Node/Python，以及 `.local/native/` 下的 `ffmpeg.exe`、`ffprobe.exe` 和 `libass.dll`。

Mac：

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.lock

cd apps/desktop
npm ci
npm start
```

Windows：

```bat
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install -e ".[dev,readings,separation,transcription,alignment,lyrics]"

cd apps\desktop
npm ci
npm start
```

开发版项目库默认在 `.local/desktop/Projects/`。素材检测、生成和导出依赖本机 Python 环境；可用 `KANA_FFMPEG`、`KANA_FFPROBE`、`KANA_LIBASS` 指定二进制。

`npm run dev` 只打开浏览器界面，没有本地保存、模型调用或导出。

命令行和 MCP 可以不点界面完成同样的制作步骤。窗口开着时，命令会交给当前客户端，界面会显示「AI 正在操作」：

```sh
cd apps/desktop
npm run cli -- status
npm run cli -- project create --title "幻世的尽头" --video ./mv.mp4 --file ./lyrics.txt
npm run mcp
```

Mac 分离、听写和对齐需要额外依赖：

```sh
.venv/bin/python -m pip install -r requirements-audio.lock
```

Windows 使用上面的 extras 安装；有 NVIDIA CUDA 时听写和对齐走 GPU，否则回退到 CPU。

测试：

```sh
(cd apps/desktop && npm test)
.venv/bin/python -m pytest -q
.venv/bin/python docs/contracts/validate.py
```

打包步骤见[发行文档](docs/engineering/release.md)。可用[本地评测工具](docs/engineering/accuracy.md)分别比较听写错误率和逐句时间误差。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `apps/desktop/` | Electron + React 桌面端 |
| `engine/kana_engine/` | 注音、布局和导出引擎 |
| `scripts/` | 媒体处理、模型、打包工具 |
| `tests/` | 引擎测试 |
| `resources/fonts/` | 日文字体与许可 |
| `docs/` | 产品、架构和验证记录 |

更完整的阅读顺序见 [文档导航](docs/README.md)。产品范围见 [product.md](docs/product.md)，校对与导出见 [review.md](docs/specs/review.md)。

## 已知限制

- v0.5.4 起提供 macOS Apple Silicon 与 Windows x64 安装包。v0.5.0 到 v0.5.3 的自动构建失败，没有安装包。没有 NVIDIA CUDA 时，Windows 听写和对齐回退到 CPU。Intel Mac 尚未支持。
- 尚未在干净机器上完成公开发行验收。暂不支持剪辑、变速或升降调。
- 听写、网站歌词查询和自动对齐的质量仍不稳定，不能代替校对。
- 修改样式或时间后需要先保存，预览才会重新按成片规则排版。
