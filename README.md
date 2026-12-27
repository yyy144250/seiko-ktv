# seiko · 日语 KTV 字幕制作

把本地日语 MV 做成跟唱视频。汉字上方标平假名，唱到哪里，歌词就变色到哪里。想跟唱可以保留原声，想自己唱可以分离伴奏。

**[下载 Windows x64 版](https://github.com/yyy144250/seiko-ktv/releases/download/v0.13.0/seiko-0.13.0-windows-x64.zip)**　·　**[下载 Mac M 系列版](https://github.com/yyy144250/seiko-ktv/releases/download/v0.13.0/seiko-0.13.0-macos-arm64.dmg)**　·　[全部版本](https://github.com/yyy144250/seiko-ktv/releases)

[安装说明](docs/installation.md) · [跟着示例做一遍](docs/quickstart.md) · [常见问题](docs/faq.md) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/yyy144250/seiko-ktv/issues/new/choose)

![海边日落画面上，左右两句日文和上方的平假名逐渐变黄，下方显示中文译文](docs/assets/karaoke.gif)

*《海辺の手紙》导出效果节选。这个练习片段只有配乐，变色依据是示例 LRC 时间轴。*

## 下载

当前为 **[v0.13.0 开发预览版](docs/releases/v0.13.0.md)**。安装包已包含运行环境，无需安装 Python 或 Node.js。本地制作无需 API Key。

| 电脑 | 安装包 | 安装方法 |
| --- | --- | --- |
| Windows x64 | [ZIP · 约 743 MB](https://github.com/yyy144250/seiko-ktv/releases/download/v0.13.0/seiko-0.13.0-windows-x64.zip) | 完整解压文件夹，运行 `seiko.exe` |
| Mac M 系列 | [DMG · 约 714 MB](https://github.com/yyy144250/seiko-ktv/releases/download/v0.13.0/seiko-0.13.0-macos-arm64.dmg) 或 [ZIP · 约 609 MB](https://github.com/yyy144250/seiko-ktv/releases/download/v0.13.0/seiko-0.13.0-macos-arm64.zip) | 打开 DMG 或解压 ZIP，把 `seiko.app` 拖入「应用程序」 |

Windows 包未签名，macOS 包使用临时签名、未经 Apple 公证。暂不支持 Intel Mac。升级前请备份项目库和外部素材。

**模型按需下载。** 有时间轴的歌词可以直接沿用原时间，保留原声。需要听写、人声分离或精细音拍时，再按提示下载[对应模型](docs/installation.md#模型怎么选)。

## 使用流程

**[五步图文教程](docs/quickstart.md)**　·　[示例视频](docs/assets/seaside.mp4)　·　[日中双语 LRC](docs/assets/seaside.lrc)

1. **导入 MV**　在「我的项目」新建项目，选择带声音的视频。优先用没有内嵌字幕的版本，避免两层歌词重叠。
2. **准备歌词**　纯文本每句一行，保留重复副歌。LRC 可以直接粘贴，也支持导入 SRT 和纯文本 ASS。只有视频时，可先从音轨听写，再核对正文。
3. **生成字幕与伴奏**　选原声、生成伴奏或导入自备伴奏。没有时间轴时可用 Whisper 对齐歌声。有歌声时可选 SOFA 细化句内变色。
4. **校对预览**　逐句试听，拖动波形上的字幕块调整时间。遇到「明日」这样的多读音词，按实际唱法修改假名。
5. **导出视频**　保存校对，选好音轨，导出带字幕的 MP4。也能单独保存 ASS、SRT 或已有的伴奏 WAV。

![seiko v0.13.0 的逐句校对页，左侧显示字幕预览，右侧可编辑歌词和演唱时间](docs/screenshots/review.png)

## 校对和字幕

| 想解决的问题 | 从哪里开始 |
| --- | --- |
| 间奏还在走歌词，或整段副歌错位 | 有时间轴时，选择「全曲人声定位 · 逐句校准」，试听定位候选 |
| 假名读音不合唱法 | 保存后点「按音频核对平假名」，也可直接改「汉字读音」 |
| 唱到一半才变色，或高亮抢拍 | 先检查句子起止，再调整「变色时机」或计算精细音拍 |
| 想看译文、罗马字或大屏预览 | 在「画面设置」打开对应选项。译文需提前导入或填写，按 `T` 切换大屏预览 |

自动听写、注音和时间对齐可能出错，尤其要复听重复副歌、特殊读音和长间奏之后的第一句。[更多校对技巧和快捷键](docs/faq.md)

## 让 AI 操作客户端

在客户端右上角打开「AI 使用说明」，可以复制[操作指南](apps/desktop/shared/client-guide.md)。复制说明不会授予访问权限。需要让助手读取项目或执行校对、导出时，参阅 [CLI 和 MCP 配置](docs/engineering/agent-control.md)。

## 从源码运行

[开发环境与贡献指南](CONTRIBUTING.md) · [文档导航](docs/README.md) · [本地准确率评测](docs/engineering/accuracy.md) · [打包与发布](docs/engineering/release.md)
