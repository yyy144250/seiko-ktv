# 总体架构

状态：设计基线 · 更新：2026-11-04 · 关联：[ADR-001](../adr/001-desktop-runtime.md)。

## 1. 架构目标

将编辑体验与耗时计算分离，将用户数据与可重建结果分离，将模型实现与业务流程分离。一个模块升级时，不要求所有模块同时修改。

第一版采用 Electron + React + TypeScript 的桌面界面，Python 处理进程承载模型和字幕排版，FFmpeg/FFprobe 承载媒体探测和转码。React 只管理 UI 和编辑草稿，Main 是项目和任务的唯一提交者。

这是代码复用和本地模型生态优先的选择。安装包小并非第一优化目标；体积、冷启动和统一内存占用必须在验证阶段测量。

## 2. 进程边界

```mermaid
flowchart TD
  UI["React Renderer：编辑、预览、校对"] --> Bridge["Preload：有类型的窄接口"]
  Bridge --> Main["Electron Main：项目单写者、任务调度"]
  Main --> Store["项目 JSON、来源、任务记录、Artifact"]
  Main --> Media["受控媒体协议：资产 ID → 已授权文件"]
  Media --> UI
  Main -->|JSONL| Worker["Python Worker：一次 Attempt"]
  Worker --> Provider["分离、对齐、读音、布局 Provider"]
  Worker --> FFmpeg["FFmpeg / FFprobe / libass"]
  Worker --> Work["Attempt 临时输出"]
  Work -->|验证后提交| Main
  Main --> Network["按需下载模型、导入歌词、可选云服务"]
```

### Renderer

负责项目视图、视频播放、歌词与时间编辑、问题列表、任务进度。运行沙箱化页面，`nodeIntegration=false`、`contextIsolation=true`、`sandbox=true`。不接触 Python、shell、任意文件路径或数据库，不直接下载模型。

普通编辑在本地草稿中实时反馈，再通过有类型的命令提交给 Main。来自 Main 的新版本以 patch/snapshot 更新，不能混入 Worker 的原始输出。

### Preload

通过 `contextBridge` 暴露窄接口，例如 `project.applyEdit`、`jobs.start`、`jobs.cancel`、`media.choose`。不暴露原始 `ipcRenderer`、`fs`、`spawn` 或任意 channel 入口。

### Main

负责窗口、文件选择、项目单写者、事务式保存、任务调度、缓存注册、受控媒体 URL、配置、凭据、模型下载和导出发布。

Main 以异步 `spawn` 启动随应用交付的 Python 或 FFmpeg，不用同步调用处理长任务。直接启动的媒体进程与 Python 内部启动的进程都必须纳入同一取消与退出管理。

### Python Worker

每次 Attempt 启动一个 Worker，接收一次 `job.start`，运行指定阶段并输出 JSONL 事件。使用后台输入读取以响应取消；stdout 只用于协议，第三方日志重定向到 stderr。

Worker 只读取任务输入快照、只写本次 Attempt 的输出目录。它可以调用 FFmpeg 子进程，但不能写 `project.json` 或发布最终视频。阶段结束后退出，及时释放模型占用的统一内存。常驻模型池作为后续性能优化，不进入首版。

### 原生依赖

FFmpeg/FFprobe、libass、字体度量依赖、模型运行时按架构随应用或引擎包交付。所有路径由 Main 解析，不依赖终端 PATH 或用户自行安装 Homebrew。

## 3. 业务模块边界

- `project`：命令、版本、校验、保存、迁移、撤销记录。无模型依赖。
- `media`：探测、时间映射、分析音频、代理视频、波形。输出资产和媒体元数据。
- `lyrics`：来源导入、格式解析、正文规范化、版本匹配提示。
- `readings`：读音候选、范围映射、人工覆盖。不能生成时间轴。
- `alignment`：接受音频与文本映射，返回时间候选与问题。不能改歌词正文。
- `separation`：接受音频与模型配置，输出 stems 及长度/延迟校验结果。
- `layout`：接受正文、读音、样式、目标画布，输出 glyph/run 定位与 ASS。
- `export`：锁定输入快照，验证媒体与布局、渲染校样/视频、验证并发布。
- `models`：注册、下载、完整性、许可和设备能力；不替其他模块决定处理效果。
- `jobs`：依赖调度、资源限制、取消、恢复、结果提交；不包含具体算法。

## 4. 依赖方向

UI → 受控客户端接口 → 应用服务 → 领域模型/契约。具体 Provider 和文件系统属于适配层，实现领域要求的接口。领域层不 import Electron、React、PyTorch 或 HTTP 客户端。

TypeScript 和 Python 共享 JSON Schema 作为跨语言边界，分别生成或验证自己的类型；不把某个语言的类序列化协议当公共格式。

未来代码结构建议：

```text
apps/desktop/       Electron Main、Preload、React Renderer
packages/domain/   项目命令、语义校验、版本和依赖规则
packages/contracts/ 从 docs/contracts 迁入的可执行协议源
packages/ui/        不带业务 IO 的编辑器组件
engine/kana_engine/ Python 阶段执行器、Provider、布局
resources/         字体、受控原生二进制及许可清单
tests/fixtures/    可分发的合成数据与接口样例
docs/              设计与运维说明
```

实施时若将 Schema 移至 `packages/contracts`，文档改为链接该源，不保留两份手写 Schema。

## 5. 数据和网络边界

原视频默认按引用导入，可选复制进项目；所有输出写到新文件。预览通过 `app-media://` 的项目资产 ID 访问，Main 解析真实路径，校验项目授权、realpath 和 Range 请求。此方案必须通过拖动播放验证，不假设简单 URL 转发就支持所有编码和区间读取。

外部网页不加载进有特权的 Renderer。UtaTen 通过受控来源适配器获取；外部链接使用系统浏览器。详情 URL、重定向和响应体都视为外部输入。

默认只有模型下载、用户主动的歌词来源请求会联网。自定义云端模型功能由用户配置后显式启用，数据范围和服务商在调用前可见。凭据通过系统保护存储，不能写入项目、日志或导出文件。

## 6. 并发与资源

默认同时最多运行一个重模型阶段；全长导出也占用重任务槽，避免和人声分离争用统一内存。短片段校样与轻量导入按有界队列执行。

编辑界面必须保持响应。用户在计算时编辑输入后，旧结果仍可落盘为候选，但必须通过版本验证才能应用。取消任务不回滚已确认的人工编辑。

## 7. 演进位置

更换分离模型只改 Provider、注册表和兼容测试；增加歌词站点只改来源适配器；逐词高亮需要新增 token timing 和布局能力，须走数据迁移；支持新平台只改运行时能力、打包和对应验收，不改核心歌词数据。

平台差异集中在三处：`engine/kana_engine/models.py` 与 `apps/desktop/shared/models.mjs` 使用同一套逻辑模型 ID；`engine/kana_engine/runtime.py` 与 `apps/desktop/electron/runtime.mjs` 解析各平台的 Python、Worker 和原生库名称；`engine/kana_engine/asr.py` 把 Apple Silicon 的 MLX 与 Windows x64 的 faster-whisper 收成同一听写/对齐接口。界面、项目 JSON 和生成流程不按平台分叉。Windows 没有可用 CUDA 时，听写和对齐回退到 CPU，并把回退原因写进任务报告。

不提前引入云后端、账号系统、微服务、公共插件执行环境或 GPU 服务。第一版的跨进程协议已经为后续替换计算后端保留边界。
