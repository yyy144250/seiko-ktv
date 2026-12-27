# seiko 客户端使用说明

这是给 AI 助手的操作指南。先确认你能使用的工具和目标项目。复制这份说明不会连接客户端，也不会发送歌词、媒体或项目数据。

## 连接和查看项目

已接入 seiko MCP 时，用 client_guide 读本说明，用 project_list 查项目编号，用 status 查任务状态，用 project_open 打开项目。遇到同名项目时用编号区分。先核对当前素材和生成结果，保留用户未保存的修改。

有源码和本机命令权限时，在仓库根目录运行 node apps/desktop/cli/seiko.mjs guide。用 --help 查命令，或以 mcp 参数启动 stdio 服务。CLI 成功结果在 value 中。源码默认项目库和安装版分开，连接已打开的客户端时需指向同一 KANA_DESKTOP_DATA。没有连接时只能提供操作指导，不能声称已读取或修改项目。

## 导入和生成

用 project_create 建项目，video_import 导入本地 MV，video_relocate 重新定位移动后的原片。lyrics_set 写入歌词，保留重复段落。subtitles_import 支持 SRT、LRC、ASS。instrumental_import 可导入与 MV 等长的伴奏。写入新歌词前先检查已有校对内容。

generate 生成注音、时间和音轨。audio 取 separate、original 或 imported，分别表示分离伴奏、保留原声和使用导入伴奏。匹配的导入时间优先。align 控制自动对齐，smartAlignment 开启实验性分段对齐。缺模型时到客户端「模型设置」检查安装状态。

生成时传 moraAlignment 为 true 可用 SOFA 对齐日语音拍，需要已安装模型和有效演唱时间。已有校对稿可在客户端「逐句校对」中计算音拍。只改显示效果时无需重新生成。

## 改画面和变色

调用 review_settings 只传 project，读取 settings、generationId、revision、framePixels 和 availableAudio。改动时传同一个 project、刚读到的 generationId 和 revision，再传最小 patch。版本冲突时重新读取。修改后回读检查。CLI 可用 review settings --describe 查范围和可选值。

如果黄色高亮抢拍，先检查现有的变色时机。设为 0 可与对齐结果同步。需要延后 100 毫秒时，提交 {"patch":{"fillLeadMs":-100}} 并带上项目和版本字段。fillLeadMs 取 -200 到 200 毫秒，步长 10 毫秒。负值延后，正值提前。新稿默认同步，旧稿保留原设置。只平移高亮，不改演唱时间、读音和音拍。仅某一句偏早时，先复核该句的对齐结果。

想提前看到白色歌词用 leadInMs，想唱完多留一会用 holdMs。两者取 0 到 1500 毫秒，默认分别为 300 和 600。下一组出现时结束停留。karaoke 控制渐进变色，moraEnabled 控制是否使用已有精细音拍。countdown 只控制开场圆点。

layout 取 pair 或 single。mode 取 ruby 或 parentheses。showRomaji、showTranslation、showChorus 控制罗马字、译文和合唱。style 可局部改字号、颜色、描边、位置、边距和画幅。只改 fontSizePx 会联动 rubySizePx。导出 audio 取 original 或 instrumental，先核对可用音轨。

## 查某一秒的字幕

调用 review_preview 查询已保存的时间轴。atMs 是视频起点算起的毫秒数，2 分 55 秒填 175000。visible 中 phase 表示实际演唱区间，upcoming 是预显，singing 是演唱中，finished 是唱完后仍可见。fillSource 取 mora、words、estimated 或 off，分别表示音拍、词时间、估算或关闭。每句的 fillLeadMs 是实际生效的偏移。提前受本组出现时间限制，延后受唱完停留、下一组出现和视频结束时间限制。此查询不会播放或分析声音。

## 校对读音和时间

用 review_show 查校对稿、时间问题和未确认数量。project.generation.lines 中的 readingChanges 含原读音、候选和证据。歌词里的普通括号会保留在正文里。特殊读音需核对后写到 readings，不能把听写结果或已听取句数当作人工确认。

客户端「平假名核对」支持试听后采用、改用候选或还原。已确认的读音不会被批量采用改写。手动改选后只需重新确认该句读音。在校对页可拖波形边界、拆分合并、锁定时间、局部重算和循环试听。大屏预览按 T，播放器聚焦后按 F 全屏。这些播放操作需要在窗口中完成。

用 review_apply 提交完整 review。保留原行 ID、未改字段和锁定。startUs 和 endUs 用整数微秒。readings 用 Unicode 码点下标，含 start 不含 end。改读音后清除该句 readingsConfirmed 和 confirmed，保留正文与时间确认。改正文、读音或时间后移除该句过期的 mora，不手写音拍。未经人工核对不要代为确认。

## 保存和导出

先检查时间缺失、越界和重叠。用 export_video 导出 MP4，同时生成同名 ASS 和布局 JSON。选择没有同名文件的新路径。只有用户接受未校对内容时才传 allowUnreviewed 为 true。export_sidecar 可单独导出 ass、srt 或 instrumental。变色、提前和停留作用于预览、ASS 和 MP4，SRT 保留原演唱时间。
