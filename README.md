# seiko

面向桌面的日语 MV 字幕工具。导入本地视频后，可以准备歌词、生成平假名注音、对齐演唱时间、分离伴奏，再校对并导出带 KTV 字幕的 MP4。

产品展示名为 **seiko**。仓库和内部包仍保留早期工作名，不影响日常使用。

## 下载

当前版本是 **v0.5.3**。推送标签后，GitHub Actions 会生成 macOS Apple Silicon 与 Windows x64 安装包：

- [Release 页面](https://github.com/yyy144250/seiko-ktv/releases/tag/v0.5.3)
- [v0.5.3 说明](docs/releases/v0.5.3.md)
- macOS DMG：`seiko-0.5.3-macos-arm64.dmg`
- macOS ZIP：`seiko-0.5.3-macos-arm64.zip`
- Windows ZIP：`seiko-0.5.3-windows-x64.zip`

这是开发预览版。macOS 使用 ad-hoc 签名，未经 Apple 公证；Windows 包未签名。上一版已发布的 Mac 安装包仍可从 [v0.4.0](https://github.com/yyy144250/seiko-ktv/releases/tag/v0.4.0) 下载。

## 能做什么

- 用本地 MV 制作「原画面 + 伴奏或原声 + 日语振假名」视频。
- 项目库可以用文件夹把同一歌手的歌放在一起。
- 歌词可以粘贴、导入 TXT / SRT / LRC / ASS，也可以从音轨听写，或按歌名查询 UtaTen。
- 校对页可改正文、读音和时间，支持拆句、合句、删句，以及波形拖动。
- 预览和导出支持上方注音或括号注音、渐进变色、左右双句、开唱倒计时。渐进变色默认开启。

自动听写、网站歌词和时间对齐都只是草稿，导出前需要人工校对。产品不依赖画面字幕，也不做剪辑、变速或升降调。

## 使用流程

1. **导入 MV**：选择本地视频。选好文件后才会检测素材并显示进度。空白项目可以一次导入多支 MV，每支单独建项。
2. **准备歌词**：粘贴或导入歌词。没有现成歌词时，可以听写或查找来源。
3. **生成字幕与伴奏**：生成平假名，把歌词对齐到演唱时间，并按需分离人声。
4. **校对预览**：对照画面和波形改歌词、读音和时间，同时确认字幕样式。
5. **导出视频**：选择原声或伴奏，保存 MP4。

已经有伴奏或带时间轴的字幕时，可以跳过对应计算。

## 校对和字幕

校对页下方是画面设置，改完可以直接看预览：

- **左右双句**：上一句在左、下一句在右并略低。单句也可以改成单独一行。
- **倒计时圆点**：单独占一行，出现时歌词已经在画面上。只用于第一句，以及新段落或间隔至少 4 秒后的第一句。
- **渐进变色**：默认开启。按句内文字组均分时长，不是逐字听写结果。
- **字幕提前出现**：默认提前 0.3 秒，结束时间不变。

快捷键：空格播放或暂停，↑ / ↓ 切句，I / O 设置当前句起止。点波形可跳转，拖字幕块可改时间。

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

Mac 分离、听写和对齐需要额外依赖：

```sh
.venv/bin/python -m pip install -r requirements-audio.lock
```

Windows 使用上面的 extras 安装；有 NVIDIA CUDA 时听写和对齐走 GPU，否则回退到 CPU。

测试：

```sh
cd apps/desktop && npm test
.venv/bin/python -m pytest -q
.venv/bin/python docs/contracts/validate.py
```

打包步骤见 [发行文档](docs/engineering/release.md)。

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

- v0.5.3 起提供 macOS Apple Silicon 与 Windows x64 安装包。v0.5.0、v0.5.1 和 v0.5.2 的自动构建失败，没有安装包。没有 NVIDIA CUDA 时，Windows 听写和对齐回退到 CPU。Intel Mac 尚未支持。
- 安装包未签名公证，也还没有在干净机器上完成公开发行验收。
- 听写、UtaTen 查询和自动对齐的质量仍不稳定，不能代替校对。
- 预览字幕用于编辑，最终成片以导出引擎的排版为准。
