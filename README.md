# seiko

面向 macOS 的日语 MV 字幕工具。导入本地视频后，可以准备歌词、生成平假名注音、对齐演唱时间、分离伴奏，再校对并导出带 KTV 字幕的 MP4。

产品展示名为 **seiko**。仓库和内部包仍保留早期工作名，不影响日常使用。

## 下载

当前公开安装包仍是 **v0.2.0**，适用于 Apple Silicon Mac：

- [DMG](https://github.com/yyy144250/seiko-ktv/releases/download/v0.2.0/seiko-0.2.0-macos-arm64.dmg)
- [ZIP](https://github.com/yyy144250/seiko-ktv/releases/download/v0.2.0/seiko-0.2.0-macos-arm64.zip)
- [Release 页面](https://github.com/yyy144250/seiko-ktv/releases/tag/v0.2.0)
- [v0.2.0 说明](docs/releases/v0.2.0.md)

这是开发预览版，使用本机 ad-hoc 签名，未经 Apple 公证。仓库为私有，下载需要有访问权限的 GitHub 账号。

`main` 上还有 v0.2.0 之后的改动，包括波形校对、应用图标、左右双句字幕和开唱倒计时。要用这些功能，请从源码运行。

## 能做什么

- 用本地 MV 制作「原画面 + 伴奏或原声 + 日语振假名」视频。
- 歌词可以粘贴、导入 TXT / SRT / LRC / ASS，也可以从音轨听写，或按歌名查询 UtaTen。
- 校对页可改正文、读音和时间，支持拆句、合句、删句，以及波形拖动。
- 预览和导出支持上方注音或括号注音、渐进变色、左右双句、开唱倒计时。

自动听写、网站歌词和时间对齐都只是草稿，导出前需要人工校对。产品不依赖画面字幕，也不做剪辑、变速或升降调。

## 使用流程

1. **导入 MV**：选择本地视频。空白项目可以一次导入多支 MV，每支单独建项。
2. **准备歌词**：粘贴或导入歌词。没有现成歌词时，可以听写或查找来源。
3. **生成字幕与伴奏**：生成平假名，把歌词对齐到演唱时间，并按需分离人声。
4. **校对预览**：对照画面和波形改歌词、读音和时间，同时确认字幕样式。
5. **导出视频**：选择原声或伴奏，保存 MP4。

已经有伴奏或带时间轴的字幕时，可以跳过对应计算。

## 校对和字幕

校对页下方是画面设置，改完可以直接看预览：

- **左右双句**：上一句在左、下一句在右并略低。单句也可以改成单独一行。
- **倒计时圆点**：单独占一行，出现时歌词已经在画面上。只用于第一句，以及新段落或间隔至少 4 秒后的第一句。
- **渐进变色**：按句内文字组均分时长，不是逐字听写结果。
- **字幕提前出现**：默认提前 0.3 秒，结束时间不变。

快捷键：空格播放或暂停，↑ / ↓ 切句，I / O 设置当前句起止。点波形可跳转，拖字幕块可改时间。

## 从源码运行

需要 Apple Silicon Mac、Node.js 22.12+、Python 3.12，以及带 libass 的 FFmpeg / FFprobe。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.lock

cd apps/desktop
npm ci
npm start
```

开发版项目库默认在 `.local/desktop/Projects/`。素材检测、生成和导出依赖本机 Python 环境；可用 `KANA_FFMPEG`、`KANA_FFPROBE`、`KANA_LIBASS` 指定二进制。

`npm run dev` 只打开浏览器界面，没有本地保存、模型调用或导出。

分离、听写和对齐需要额外依赖：

```sh
.venv/bin/python -m pip install -r requirements-audio.lock
```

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

- 仅面向 Apple Silicon；Intel Mac 和其他系统尚未支持。
- 安装包未签名公证，也还没有在干净机器上完成公开发行验收。
- 听写、UtaTen 查询和自动对齐的质量仍不稳定，不能代替校对。
- 预览字幕用于编辑，最终成片以导出引擎的排版为准。
