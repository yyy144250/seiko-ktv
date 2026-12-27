# 通过 CLI 和 MCP 校对 seiko 项目

首次使用可先调用只读工具 `client_guide` 或运行 `node apps/desktop/cli/seiko.mjs guide`，返回与客户端「AI 使用说明」相同的[操作指南](../../apps/desktop/shared/client-guide.md)。这一步不访问项目库。

从仓库根目录运行 `node apps/desktop/cli/seiko.mjs --help`。源码版默认使用 `.local/desktop`，可用 `KANA_DESKTOP_DATA` 指向与桌面端相同的数据目录。窗口打开时由客户端处理请求。遇到未保存编辑或任务占用，请保留窗口内容，待保存或任务结束后重新读取。

桌面、CLI 和 MCP 默认读写同一用户的模型目录，项目库仍独立。可用 `KANA_MODEL_DIR` 覆盖路径。显式指定 `KANA_DESKTOP_DATA` 时，未覆盖的模型目录为其下的 `models`。只有用户从桌面端发起并确认下载才会联网安装模型。CLI 和 MCP 缺少模型时仍返回预检错误。音频核对统计表示引擎处理的句数，歌词列表的确认计数要求正文、读音、时间三项都已确认。不要根据自动结果批量勾选。

在支持 stdio 的 MCP 客户端里配置以下命令，替换为本机的绝对路径。更新源码后重启 MCP 服务，让客户端重新加载工具描述。

```json
{
  "mcpServers": {
    "seiko": {
      "command": "node",
      "args": ["/path/to/seiko/apps/desktop/cli/seiko.mjs", "mcp"]
    }
  }
}
```

## 只改显示效果或导出音轨

1. 用 `project_list` 找到项目 ID。用 `review_settings` 只传 `project`，读取当前 `settings`、实际输出尺寸 `framePixels` 和可用导出音轨 `availableAudio`。
2. 用上一步返回的 `generationId` 和校对稿的 `revision` 提交最小修改。以下示例把每组字幕的停留时间改为 0.8 秒、正文字号改为 60。请求中的 ID 和版本号仅作演示。
3. 回读确认。遇到版本变化，重新读取并核对差异。不要直接覆盖新稿。只调整设置时无需运行生成或提交整份校对稿。

```json
{
  "project": "PROJECT_ID",
  "generationId": "GENERATION_ID",
  "revision": 3,
  "patch": {"holdMs": 800, "style": {"fontSizePx": 60}}
}
```

命令行成功时从输出的 `value` 取值。下列命令在仓库根目录执行。也可以用 `--file patch.json` 代替 `--patch`，文件中只写 patch 对象的内容。

```sh
node apps/desktop/cli/seiko.mjs project list
node apps/desktop/cli/seiko.mjs review settings --describe
node apps/desktop/cli/seiko.mjs review settings --project PROJECT_ID
node apps/desktop/cli/seiko.mjs review settings --project PROJECT_ID --generation-id GENERATION_ID --revision 3 --patch '{"holdMs":800,"style":{"fontSizePx":60}}'
node apps/desktop/cli/seiko.mjs review preview --project PROJECT_ID --at-ms 175000
```

| 用户意图 | 操作与边界 |
|---|---|
| 在窗口内看大一点 | 「大屏预览」或 T。播放器聚焦时 F 进入全屏，Esc 逐层退出。预览大小、循环、试听音轨和音量仅在窗口内生效。保留成片画幅。 |
| 提前显示、延迟收起 | `leadInMs` 和 `holdMs` 各为 0–1500 的整数，默认 300 和 600。下一组出现时立即切换。仅影响预览、ASS、MP4。 |
| 调整高亮时机 | `fillLeadMs` 为 -200 到 200 毫秒，步长 10 毫秒。负值延后，正值提前，0 同步。新稿默认同步，已保存值保留。高亮抢拍可试 `{"fillLeadMs":-100}`，无需重新对齐。 |
| 双句、注音、变色、倒计时 | `layout` 取 pair 或 single，`mode` 取 ruby 或 parentheses。`karaoke` 控制变色，`countdown` 只控制开场。 |
| 精细音拍和词级变色切换 | 在 `review_settings` 将 `moraEnabled` 设为 true 或 false。仅在开启 `karaoke` 且该行已有有效音拍时使用。关闭后保留数据。 |
| 罗马字、翻译或合唱 | `showRomaji`、`showTranslation`、`showChorus` 控制显示。翻译与合唱需有对应的逐句内容。 |
| 字号、位置、颜色、画幅 | 在 `style` 中局部更新。`fontSizePx` 范围为 48–144，默认 80。单改正文字号会联动注音字号。要固定注音字号请同时传 `rubySizePx`。自定义尺寸用 custom 和偶数宽高。以 `--describe` 或 MCP 工具参数为准。 |
| 导出原声或伴奏 | 校对设置 `audio` 取 original 或 instrumental。伴奏需已生成或导入。 |

## 查询某一秒为什么有字幕

调用 `review_preview`，传入 `{"project":"PROJECT_ID","atMs":175000}` 查询 2 分 55 秒。`visible` 中 upcoming 表示提前或同组预显，singing 表示落在稿件的演唱区间，finished 表示唱完后仍在同组显示或停留。另看 `countdown` 判断开场提示。`fillSource` 为 mora 时使用精细音拍，words 时使用对齐词时间并估算词内进度，estimated 时按读音长度估算，off 表示关闭变色。每句的 `fillLeadMs` 给出受本组可见时间限制后的实际偏移，关闭变色时为 0。提前时可能在 upcoming 阶段开始高亮，延后时可能在 finished 阶段完成高亮。此查询只计算已保存的时间轴，不播放、不听音。若间奏被标为 singing，应核对起止时间和原声。

## 生成、逐句修改与导出

- `generate` 的 `audio` 取 separate、original 或 imported。已导入且匹配的字幕时间优先。需要对齐时，`smartAlignment: false` 使用全曲对齐和异常片段复核，true 试用分段对齐。省略时跟随启动配置，默认全曲。CLI 对应 `--smart-alignment true|false`。关闭 `align` 可手动校时。
- 生成时可传 `moraAlignment: true`（CLI 用 `--mora-alignment true`），需安装 SOFA 日语歌声模型并有导入或自动对齐的演唱时间。默认关闭。历史项目在桌面「逐句校对」点「计算音拍」，试听后保存。仅切换设置不会启动计算。保留已有的 `line.mora`，不要手写曲线。改正文、读音或演唱起止后该行原有音拍失效。
- `review_show` 返回校对稿、问题和未确认数量。检查 `project.generation.lines` 中的读音证据和对齐警告。词典候选和待试听项都不能代替听音确认。
- 需要改词、注音或时间时，向 `review_apply` 提交项目 ID 和完整 `review`。CLI 的 `review apply --file` 只接受 `value.review` 部分。行和词的起止时间用整数微秒。保留行 ID、来源、词时间、锁定和未修改的确认信息。未经用户核对，不要批量确认。
- 导出 MP4 时选择新的文件名，检查同名 ASS 和布局 JSON。只有用户明确接受未确认稿时才启用 `allowUnreviewed` 或 `--allow-unreviewed`。
