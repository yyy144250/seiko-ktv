# macOS 打包、签名、分发与诊断

状态：设计基线 · 更新：2026-11-04 · 关联：[ADR-005](../adr/005-macos-distribution.md)。

## GitHub 版本发布（2026-11-06）

当前按用户决定采用 GitHub Releases 分发开发包，不将 Developer ID 和公证作为开发版发布的前置条件。macOS 对网络下载应用的系统检查仍然存在，发布说明明确标注未公证。Windows 开发包目前未做 Authenticode 签名。

根目录 `VERSION` 是版本号事实源，格式为 `MAJOR.MINOR.PATCH`。`scripts/version.py` 同步 Electron package/lockfile、Python 项目和引擎版本，界面从 package.json 读取版本。GitHub 开发预览使用 prerelease 标记；数字版本本身可用于 macOS 两个 Bundle 版本字段。

每个版本对应固定 Git 标签和源码提交，安装包名包含版本与架构。修复递增 PATCH、功能递增 MINOR、不兼容大改递增 MAJOR；不替换已发布版本的同名安装包。`release.json` 和 `SHA256SUMS.txt` 记录源提交与产物摘要。应用中也包含 build.json，供后续定位当前安装的是哪个构建。

自动发布走 GitHub Actions，工作流文件是 `.github/workflows/release.yml`。推送与 `VERSION` 一致的 `v*` 标签后：

1. [`macos-15` Apple Silicon 构建机](https://github.com/actions/runner-images/blob/main/README.md) 安装依赖，运行 `scripts/prepare_native.py` 准备可搬迁的 ffmpeg / libass，测试后打出 macOS ZIP 和 DMG。
2. `windows-latest` 用 MSYS2 安装 libass，同样准备原生工具并打出 Windows ZIP。
3. 两个平台都成功后，`assemble_release.py` 合并产物，`publish_release.py` 创建 draft prerelease，核对远程 SHA-256 后再公开。

```sh
# 编辑 VERSION 后同步，完成测试并提交全部代码和文档。
.venv/bin/python scripts/version.py
.venv/bin/python scripts/version.py --check

# 写好 docs/releases/vX.Y.Z.md 并提交后，推送代码和标签。
git tag -a vX.Y.Z -m 'seiko vX.Y.Z'
git push origin main
git push origin vX.Y.Z
```

当标签对应的发布因构建工具失败且尚未创建 Release 时，可修复主分支工具后执行 `gh workflow run release.yml --ref main -f tag=vX.Y.Z`。三个任务都检出指定标签，只有 macOS 原生工具准备脚本取自本次手动运行选择的分支。源码、依赖锁、应用版本、发布说明及提交号都以标签为准。请勿移动已有标签。

标签必须指向已包含该工作流的提交。已发布的同名 Release 不会被覆盖。本地仍可分别打包，但正式发布需要两个平台的产物：

```sh
# macOS
.venv/bin/python scripts/prepare_native.py
.venv/bin/python scripts/build_engine.py --desktop
.venv/bin/python scripts/audit_bundle.py dist/seiko-worker
.venv/bin/python scripts/package_desktop.py --release --dmg --output dist/releases/macos/seiko.app

# Windows x64
.venv/Scripts/python scripts/prepare_native.py
.venv/Scripts/python scripts/build_engine.py --desktop
.venv/Scripts/python scripts/package_windows.py --release --output dist/releases/windows/seiko-windows

# 合并后发布
.venv/bin/python scripts/assemble_release.py --macos dist/releases/macos --windows dist/releases/windows --output dist/releases/vX.Y.Z
.venv/bin/python scripts/publish_release.py dist/releases/vX.Y.Z --repo yyy144250/seiko-ktv --notes docs/releases/vX.Y.Z.md
```

发布脚本先建立草稿、上传两个平台的安装包、manifest 和校验清单，再核对 GitHub 返回的每个资产字节数和 SHA-256，通过后发布 prerelease。失败保留草稿，不暴露不完整下载；重试前检查已有草稿，不通过覆盖资产改变历史版本。大文件只作为 Release 附件上传，Git 仅保存源码、文档与小型资源。

首版说明见 [v0.1.0](../releases/v0.1.0.md)。运行环境、模型权重和项目格式拥有独立的兼容约束，应用版本递增不自动意味着项目格式需要迁移。

## macOS 15 的 MLX 发布检查

从 v0.10.1 开始，`requirements-audio.lock` 固定 Python 3.12 的 macOS 15 ARM64 版 mlx、mlx-metal 下载地址和校验值。相同版本号也可能对应更高系统要求的二进制文件。更新时同时检查两份 wheel，构建前和冻结后各检查一次 WHEEL 标签。CI 在 macOS 15 对签名后的应用运行模型清单、自动设备选择和 CPU 试算。

本地验收应挂载 DMG，复制应用到单独目录后运行其中的 `Contents/Resources/seiko-worker/seiko-worker check_mlx.py`。硬件支持 Metal 时检查输出是否为 gpu。用 `SEIKO_MLX_DEVICE=cpu` 单独测试回退。每次 Whisper 工作进程会隔离运行一次试算，防止不兼容的 Metal 依赖在导入时中止整个任务。CPU 路径用 PyTorch 直接读取现有的两种受支持的 Whisper 权重。请用有权使用的本机音频检查实际听写、对齐和音频核对结果，单独的模型清单无法证明这些功能可用。

## 2026-11-06 开发包

已增加完整桌面 Worker 打包入口，包含媒体探测、词典、分离、MLX 听写/对齐、局部候选、导出、歌词来源和模型管理。打包版从 `Contents/Resources/seiko-worker` 解析引擎，不依赖源码 `.venv`；用户数据写入 `~/Library/Application Support/seiko`，模型单独下载。

```sh
.venv/bin/python scripts/build_engine.py --desktop
.venv/bin/python scripts/audit_bundle.py dist/seiko-worker
.venv/bin/python scripts/package_desktop.py --output dist/seiko-macos/seiko.app --dmg
```

输出目录必须未存在；命令生成应用、ZIP 和可选 DMG。默认本机 ad-hoc 签名。`--identity` 和 `--notary-profile` 提供签名/公证执行入口，但当前机器没有有效签名身份，尚未做正式发行验证。不要把开发包称为已公证发行版。

当前包不自动搬迁开发工作区的加密密钥，避免因应用身份不同使旧配置损坏。可继续使用开发版工作区；正式项目迁移和签名后的密钥兼容需独立验收。v0.1 更新仍采用手动下载并替换应用，用户数据独立保留。

已实际发现并修复 PyInstaller 对 SciPy 1.18 的动态模块、Whisper tokenizer 文件和 torchvision 0.29 的 `_C_stable` 原生库遗漏；包内实际词典、单句 MLX 推理、四秒分离和六秒 MP4 导出已执行。322 个 Mach-O 的静态审计未发现构建机路径依赖或无效签名；这不替代干净 Mac 验证。完整包约 1.5 GB（不含模型），后续可缩减依赖。

## 1. 首个目标

Apple Silicon arm64，建议 macOS 14 起验证。系统最低版本由 Electron、Python、PyTorch/ONNX、FFmpeg 和字体原生依赖的交集决定；验证完成前这只是目标基线。Intel 独立构建后再评估，不通过 Universal 包名宣称已支持。

首版以签名、公证的 DMG 直接分发。Mac App Store 沙箱、商店审核和相关文件权限为后续单独项目。

## 2. 应用内容

Electron 基础应用、Preload/Renderer、Python Worker 及运行时、必要依赖、FFmpeg/FFprobe/libass、受控字体、模型注册表和许可清单。权重默认不塞入基础 DMG，首次按需下载。

终端用户不能被要求安装 Python、Node、Homebrew 或手动配置 PATH。开发者环境可以使用包管理器，但生产启动路径必须完全由 app resources 解析。

## 3. 引擎打包验证

S0 比较可搬迁 Python 环境与 PyInstaller onedir 等方案，先做最小可启动 arm64 包；选择后记录版本和构建命令。涉及 PyTorch、ONNX、MeCab、shaping 的动态库必须逐个检查架构、加载路径和签名。

Worker、原生二进制、模型之外的可执行资源放在可直接执行的 resources 目录，不藏在不可执行的 ASAR 内。只读应用目录不写日志、模型或临时产物。

依赖版本通过 lockfile 和构建 manifest 固定；文档不以浮动 latest 为发布配置。

## 4. 签名与公证

发行流水线：在 macOS 构建 → 检查全部嵌套可执行文件和 dylib → 使用最小必要 entitlements 签名 → 打包 → Apple notarization → staple → 在干净机器从下载位置安装验证。

Apple Developer 证书和公证凭据属于发布环境配置，不写入仓库或项目。开发构建可以本机验证流程，但不能替代签名发行测试。应用不指导普通用户关闭 Gatekeeper 或系统安全设置。

## 5. 依赖与许可

FFmpeg 的许可受具体编译选项和链接库影响；是否启用 GPL 组件、libx264 等必须以实际构建确认。应用代码、模型权重、字典和字体分别核对许可，不能由上游项目一个 LICENSE 推导全部可分发。

发布附依赖版本、许可文件、版权声明和必要的源码/获取说明。UtaTen 接入条款、模型权重再分发条件未确认时，相应内容不作为已授权资源打进包。此处是明确的发行交付项，不影响先实现本地粘贴歌词流程。

## 6. 更新与兼容

v0.1 手动下载新版 DMG，自动更新后续引入。更新前不修改旧项目，首次打开时按 schemaVersion 迁移并留备份。应用、引擎、协议和模型注册表版本一并校验。

后台任务运行期间不替换引擎/模型文件。新增默认模型仅影响新任务，已有项目保留原模型记录。高版本项目被旧应用打开时只读，不进行逆向猜测迁移。

## 7. 凭据和诊断

可选云服务凭据由 Main 通过受系统保护的安全存储保存，并在签名环境验证更新后的可读性。项目 JSON、worker request、日志不能包含 API key。

本地结构化日志记录 stage、attempt ID、版本、设备、耗时和错误码；默认不记录歌词全文、网站原始 HTML、音频或完整个人目录路径。用户可主动导出诊断包，先展示包含内容；不自动上传。

## 8. 发布检查

干净 Mac 安装、首次启动、模型下载/取消/断网、原生二进制加载、至少一首完整处理、短校样与成片、Finder 重新打开、项目迁移、崩溃恢复、Unicode 路径、磁盘不足、应用退出后无遗留进程。结果附入验证报告。
