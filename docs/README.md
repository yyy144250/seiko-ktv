# seiko 文档导航

**使用客户端**　[下载与安装](installation.md) · [跟着示例制作第一段字幕](quickstart.md) · [常见问题](faq.md) · [更新记录](../CHANGELOG.md)

**使用 AI 助手**　[客户端操作说明](../apps/desktop/shared/client-guide.md) · [CLI 和 MCP 配置](engineering/agent-control.md)

**参与开发**　[搭建环境与测试](../CONTRIBUTING.md) · [评测工具](engineering/accuracy.md) · [打包和分发](engineering/release.md)

[当前开发预览版 v0.13.0](releases/v0.13.0.md) 支持 macOS Apple Silicon 和 Windows x64。下方设计文档和验证报告保留了各阶段的目标与当时的限制。了解已发布的操作方式请先看[项目首页](../README.md)和对应版本说明。

## 建议阅读顺序

1. [产品范围](product.md)：做什么、先做什么、如何认定可交付。
2. [术语与全局约定](glossary.md)：时间单位、字符偏移、状态和来源。
3. [总体架构](architecture/system.md)：进程职责、模块边界和技术选型。
4. [数据模型与项目存储](architecture/data-model.md)、[任务流水线](architecture/pipeline.md)、[进程通信](architecture/ipc.md)。
5. 根据开发任务阅读相应模块方案，并执行[测试策略](engineering/testing.md)。

## 产品与架构

- [产品范围与验收标准](product.md)
- [术语与全局约定](glossary.md)
- [总体架构与依赖方向](architecture/system.md)
- [数据模型、保存与迁移](architecture/data-model.md)
- [任务调度、缓存、取消与恢复](architecture/pipeline.md)
- [Renderer、Main、Worker 通信契约](architecture/ipc.md)

## 模块详细方案

- [从 MV 到成片的用户流程与页面职责](specs/workflow.md)
- [素材确认、生成配置与本地任务](specs/generation.md)
- [逐句校对、媒体预览与导出](specs/review.md)
- [字幕文件、歌词来源、模型安装与恢复](specs/input-recovery.md)
- [媒体导入、时间基准与代理预览](specs/media.md)
- [人声分离、伴奏导入与音轨试听](specs/separation.md)
- [歌词来源、字幕导入与 UtaTen](specs/lyrics.md)
- [只有视频时的自动歌词获取与回退](specs/automatic-lyrics.md)
- [听写、歌词对齐与时间轴校对](specs/alignment.md)
- [日语读音生成、特殊读法与字符映射](specs/furigana.md)
- [字幕排版、预览一致性与视频导出](specs/rendering.md)
- [编辑器交互、撤销与项目恢复](specs/editor.md)
- [模型注册、安装、设备选择与离线运行](specs/models.md)
- [自定义模型设置与歌词候选](specs/model-settings.md)

## 工程与迭代

- [测试样本、质量门槛与验证矩阵](engineering/testing.md)
- [桌面端打包、签名、分发与诊断](engineering/release.md)
- [v0.9.0 智能对齐开发清单与本地诊断](engineering/v0.9.0-tasks.md)
- [实施里程碑与风险验证](engineering/roadmap.md)
- [变更流程、兼容策略与文档维护](engineering/maintenance.md)
- [资料来源与验证边界](references.md)

## 契约与示例

- [契约说明](contracts/README.md)
- [项目 JSON Schema](contracts/project.schema.json)
- [Worker 消息 JSON Schema](contracts/worker-message.schema.json)
- [项目示例](contracts/examples/project.json)
- [任务请求示例](contracts/examples/job-start.json)
- [任务完成示例](contracts/examples/job-completed.json)

Schema 负责结构约束；跨字段、引用完整性、时间范围等语义约束见[数据模型](architecture/data-model.md)和[IPC](architecture/ipc.md)。不要把「通过 Schema 校验」等同于「可以安全执行」。

## 决策记录（ADR）

- [ADR-001：Electron 界面与本地处理进程](adr/001-desktop-runtime.md)
- [ADR-002：项目 JSON 为事实源，任务与缓存分离](adr/002-project-storage.md)
- [ADR-003：结构化读音与 ASS 定位排版](adr/003-ruby-rendering.md)
- [ADR-004：已知歌词优先，模型通过适配器接入](adr/004-lyrics-alignment.md)
- [ADR-005：Apple Silicon 优先与应用、模型分开交付](adr/005-macos-distribution.md)
- [ADR-006：只有视频也是首版入口](adr/006-video-only-entry.md)
- [ADR-007：多种歌词入口与用户模型配置进入首版](adr/007-lyrics-workspace.md)
- [ADR-008：演唱时间与字幕提前显示分离](adr/008-subtitle-lead-in.md)
- [ADR-009：可变校对行与局部候选](adr/009-review-structure-and-local-retry.md)

## 新文档模板

- [模块方案模板](templates/module-spec.md)
- [ADR 模板](templates/adr.md)

## 历史验证记录

- [v0.9.0 分段对齐](engineering/validation/smart-alignment-v0.9.0.md) · [桌面验收](engineering/validation/desktop-2026-11-06.md)
- [生成与导出](engineering/validation/seiko-generation-2026-11-05.md) · [歌词来源与对齐](engineering/validation/lyrics-alignment-2026-11-05.md)
- [歌词工作区](engineering/validation/desktop-2026-11-05.md) · [纯音频听写](engineering/validation/audio-only-2026-11-05.md)
- [早期基础验证](engineering/validation/s0-2026-11-04.md) · [早期分离、OCR 与导出实验](engineering/validation/s0-2026-11-05.md)。画面 OCR 实验不属于当前歌词导入流程。
