# seiko

把本地日语 MV 做成带平假名注音的 KTV 视频。保留原画面，选择原声或伴奏，跟着逐渐变色的字幕练唱。

[下载安装包](https://github.com/yyy144250/seiko-ktv/releases) · [使用流程](#使用流程) · [校对和字幕](#校对和字幕) · [从源码运行](#从源码运行)

![逐句校对界面，左侧预览双句字幕和渐进变色，右侧编辑歌词、读音与演唱时间](docs/screenshots/review.png)

*本页截图均使用 v0.6.0 界面和示例数据，视频背景为演示画面。*

## 下载

当前源码为 **[v0.9.0](docs/releases/v0.9.0.md)**。请在 [GitHub Releases](https://github.com/yyy144250/seiko-ktv/releases) 中选择对应版本和平台的安装包。

- macOS Apple Silicon 可选 DMG 或 ZIP。
- Windows x64 请下载 ZIP，解压后运行 `seiko.exe`。

开发预览版的 macOS 应用使用 ad-hoc 签名，未经 Apple 公证。Windows 包未签名。升级前请备份项目库和外部素材。上一版见 [v0.8.0](docs/releases/v0.8.0.md)。

## v0.9.0 的使用变化

- **大屏预览** 在逐句校对页按 T 即可放大视频，设置和校对工具移到下方。切换布局会保留播放进度和未保存的修改。聚焦播放器后按 F 或双击画面进入全屏，按 Esc 逐层返回。
- **自动对齐** 默认全曲对齐并复核异常片段，也能试用分段对齐。历史项目保留已保存的时间。锁定要保留的起止点后，可先预览未锁定时间的校准结果，再决定是否应用。
- **音频核对平假名** 生成时就会显示修正和待试听的读音。校对页可以再次核对、采用候选或还原。
- **AI 校对工具** 可按指定时刻查询正在显示的歌词，单独修改字号、字幕停留、导出音轨等设置。参见 [CLI 和 MCP 操作指南](docs/engineering/agent-control.md)。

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

点击视频右上角的「大屏预览」，可在下方切换「画面设置」「波形与歌词」「平假名核对」。大屏和全屏都不会改变成片尺寸。

在「画面设置」选择上方或括号注音，调整字号、颜色、位置和画面宽高，也可以显示罗马字和译文。

- **左右双句**：上一句在左、下一句在右并略低。单句也可以改成单独一行。
- **开场倒计时**在第一句开唱前单独占一行。前奏至少 2 秒时显示，最多 4 个圆点，每秒减少一个。间奏和换段时不再出现。
- **音频核对平假名**在第 3 步「生成字幕与伴奏」中自动执行。对齐后，生成页会显示修正数量、原读音和候选。导入已有时间轴且已安装所选模型时也会核对，无需重新对齐。核对时会复听候选所在句，用已安装的 Whisper 模型在原声和可用的分离人声上对比两种读音，再静音目标词复测。自动修正需要可靠的词时间和至少两组一致的评分。点击每处差异下的说明可展开评分。已有项目可保存校对稿后点「按音频核对平假名」，逐句试听、采用或还原，再保存。已确认的读音会跳过。
- **渐进变色**：默认开启。按句内文字组均分时长，不是逐字听写结果。
- **字幕提前和唱完停留**默认提前 0.3 秒显示，每组唱完最多停留 0.6 秒。下一组出现时立即切换。在「画面设置」可调整或关闭停留。预览、成片和 ASS 使用相同设置，渐进变色和 SRT 仍按演唱时间。
- **画面宽高**：默认跟随原视频。也可选 16:9、9:16、1:1、4:3，或自定义 480–3840 的偶数像素。原画面等比放入，空余留边，时长不变。

首轮听写匹配较弱时，应用会复听单句。UniDic 的其他读法、本项目已确认的注音和[歌词补充表](resources/readings/lyric-hints.tsv)只辅助寻找候选。展开核对详情可查看[候选来源与评分依据](docs/specs/furigana.md#音频核对规则)。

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
npm run cli -- review settings --describe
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
