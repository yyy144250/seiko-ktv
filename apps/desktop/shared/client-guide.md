# seiko 客户端使用说明

这是给 AI 助手的操作指南。先确认你能使用的工具和目标项目。复制这份说明不会连接客户端，也不会发送歌词、媒体或项目数据。

## 连接和查看项目

已接入 seiko MCP 时，用 client_guide 读本说明，用 project_list 查项目编号，用 status 查任务状态，用 project_open 打开项目。遇到同名项目时用编号区分。先核对当前素材和生成结果，保留用户未保存的修改。

有源码和本机命令权限时，在仓库根目录运行 node apps/desktop/cli/seiko.mjs guide。用 --help 查命令，或以 mcp 参数启动 stdio 服务。CLI 成功结果在 value 中。源码默认项目库和安装版分开，连接已打开的客户端时需指向同一 KANA_DESKTOP_DATA。没有连接时只能提供操作指导，不能声称已读取或修改项目。

## 导入和生成

用 project_create 建项目，video_import 导入本地 MV，video_relocate 重新定位移动后的原片。lyrics_set 写入歌词，保留重复段落。subtitles_import 支持 SRT、LRC、ASS。instrumental_import 可导入与 MV 等长的伴奏。写入新歌词前先检查已有校对内容。

有官方 LRC 时直接将原始文本交给 lyrics_set，或用 subtitles_import 导入文件。先导入 MV，检查返回的 importedSubtitles.cueCount 和 warning。保留 offset、重复时间标签、标记间奏的空时间戳以及逐词标记。同一时间的第一行作正文，第二行作译文，请核对顺序。无需先估算句尾转成 SRT。修改正文可在逐句校对里操作，重新写正文会解除导入时间轴关联。

使用 LRC 时，align 为 true 会用已安装的本地模型在每句时间范围内校准，保留原有逐词时间。align 为 false 时直接使用导入时间。SRT 和 ASS 默认沿用导入时间。检查 generation.phases 的时间和读音处理结果，缺模型或校准失败时会保留原时间。遇到 lrc-refinement-unreliable 时连同前后句一起试听。如果原始句首错了几秒，先核对 MV 是否有额外前奏或剪辑。调节变色时机无法修复这种错位。若目标为原时间轴的纯正文 SRT，可用 audio 为 original、align 为 false，关闭译文、罗马字和合唱后用 export_sidecar。没有显式结束时间的句子暂用下一时间戳或视频结尾。

当 SRT、ASS 或 LRC 整段错位、间奏里仍在变色时，generate 同时传 align=true 和 vocalLocation=true（CLI 加 --align true --vocal-location true）。全曲人声定位会跨出原句范围，优先听分离人声，缺人声轨时用原声，使用已安装的 Whisper。保留逐词时间。检查时间阶段的消息及每句原时间，优先试听移动超过两秒的候选和 vocal-location-uncertain 的保留句。不要自动确认。已确认的旧稿需在逐句校对页预览全曲定位候选并明确采用，锁定或手动移动过的句子会跳过。SOFA 只在定位后细化句内音拍。

generate 生成注音、时间和音轨。audio 取 separate、original 或 imported，分别表示分离伴奏、保留原声和使用导入伴奏。匹配的导入时间优先。align 控制自动对齐，smartAlignment 开启实验性分段对齐。缺模型时到客户端「模型设置」检查安装状态。

生成时传 moraAlignment 为 true 可用 SOFA 对齐日语音拍，需要已安装模型和有效演唱时间。已有校对稿可在客户端「逐句校对」中计算音拍。moraMode 选 guarded（默认稳健模式）或 direct（直接用 SOFA）。旧稿仅有稳健音拍时，需先计算一次才能直接用 SOFA。只改显示效果时无需重新生成。

## 改画面和变色

调用 review_settings 只传 project，读取 settings、generationId、revision、framePixels 和 availableAudio。改动时传同一个 project、刚读到的 generationId 和 revision，再传最小 patch。版本冲突时重新读取。修改后回读检查。CLI 可用 review settings --describe 查范围和可选值。

如果黄色高亮抢拍，先检查现有的变色时机。设为 0 可与对齐结果同步。需要延后 100 毫秒时，提交 {"patch":{"fillLeadMs":-100}} 并带上项目和版本字段。fillLeadMs 取 -200 到 200 毫秒，步长 10 毫秒。负值延后，正值提前。新稿默认同步，旧稿保留原设置。只平移高亮，不改演唱时间、读音和音拍。仅某一句偏早时，先复核该句的对齐结果。

想提前看到白色歌词用 leadInMs，想唱完多留一会用 holdMs。两者取 0 到 1500 毫秒，默认分别为 300 和 600。下一组出现时结束停留。karaoke 控制渐进变色，moraEnabled 控制是否使用已有精细音拍。direct 直接使用同一次推理给出的起止时间，不平滑。所选模式缺少完整音拍时按逐词时间变色，再按读音长度估算。review_preview 返回的 fillSource 为 direct、mora、words、estimated 或 off。countdown 只控制开场圆点。

layout 取 pair 或 single。mode 取 ruby 或 parentheses。showRomaji、showTranslation、showChorus 控制罗马字、译文和合唱。显示译文仅展示每句已有的 translation，需先填写或导入同时间戳双语 LRC，不会自动翻译。style 可局部改字号、颜色、描边、位置、边距和画幅。只改 fontSizePx 会联动 rubySizePx。导出 audio 取 original 或 instrumental，先核对可用音轨。

## 查某一秒的字幕

调用 review_preview 查询已保存的时间轴。atMs 是视频起点算起的毫秒数，2 分 55 秒填 175000。visible 中 phase 表示实际演唱区间，upcoming 是预显，singing 是演唱中，finished 是唱完后仍可见。fillSource 取 mora、words、estimated 或 off，分别表示音拍、词时间、估算或关闭。每句的 fillLeadMs 是实际生效的偏移。提前受本组出现时间限制，延后受唱完停留、下一组出现和视频结束时间限制。此查询不会播放或分析声音。

## 校对读音和时间

用 review_show 查校对稿、时间问题和未确认数量。timingHints 提示疑似过短、跨间奏或前方空档有人声的句子。分离人声中的跨片段句首候选会标 vocal-pickup-review，未解决的空档会标 vocal-gap-review，请试听后判断。confirmationSources 按 textConfirmed、readingsConfirmed、timingConfirmed 记录确认来源，manual 代表客户端手动确认，automation 代表工具提交的确认，已确认但缺少来源时只能视为未知。不要替用户确认，时间锁单独生效。检查 exportRecord 的 generationId 和 revision 是否与校对稿相同，旧成片不会自动同步。project.generation.lines 中的 readingChanges 含原读音、候选和证据。歌词里的普通括号会保留在正文里。特殊读音需核对后写到 readings，不能把听写结果或已听取句数当作人工确认。

生成时核对失败，可保存校对稿后点击「按音频核对平假名」重试。手动核对包含已有时间且有可核对注音的已确认句，跳过锁定的注音。结果按当前校对稿版本保存。已听取的句数不代表正确率。支持试听后采用、改用候选或还原。已确认的读音不会被批量采用改写。手动改选后只需重新确认该句读音。在校对页可拖波形边界、拆分合并、锁定时间、局部重算和循环试听。大屏预览按 T，播放器聚焦后按 F 全屏。这些播放操作需要在窗口中完成。

用 review_apply 提交完整 review。保留原行 ID、未改字段和锁定。startUs 和 endUs 用整数微秒。readings 用 Unicode 码点下标，含 start 不含 end。改读音后清除该句 readingsConfirmed 和 confirmed，保留正文与时间确认。改正文、读音或时间后移除该句过期的 mora，不手写音拍。未经人工核对不要代为确认。

## 保存和导出

先检查时间缺失、越界和重叠。用 export_video 导出 MP4，同时生成同名 ASS 和布局 JSON。选择没有同名文件的新路径。只有用户接受未校对内容时才传 allowUnreviewed 为 true。export_sidecar 可单独导出 ass、srt 或 instrumental。变色、提前和停留作用于预览、ASS 和 MP4，SRT 保留原演唱时间。
