#!/usr/bin/env node
/**
 * seiko 命令行。给人和 AI 用同一套制作流程，不打开窗口也能建项、生成、校对和导出。
 *
 * 成功时向 stdout 打印 JSON；失败时向 stderr 打印 `{"ok":false,"error":"..."}` 并以 1 退出。
 * 进度以 stderr 上的 `{"progress":{...}}` 行输出，避免和最终结果混在一起。
 *
 * 如果图形界面正在运行，命令会交给窗口执行，这样界面能同步刷新。
 * 窗口没开时，直接读写项目库。
 *
 * 用法见 `node apps/desktop/cli/seiko.mjs --help`。
 */

import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {clientGuide} from '../electron/client-guide.mjs';
import {Studio, defaultBase, defaultRoot, runStudioCommand} from '../electron/studio.mjs';
import {callControl, guiAlive, waitForControl} from './control-client.mjs';
import {settingsSchema, previewGuide} from '../electron/review-settings.mjs';

const HELP = `seiko 命令行

成功时 stdout 为 JSON。失败时 stderr 为 {"ok":false,"error":"..."}。
导出只创建新文件。导出视频时还会生成同名 .ass 和 .layout.json，任一文件已存在都需换名。

  guide  读取给 AI 的客户端使用说明，无需打开项目
  status [--project ID|名称]
  project list
  project create --title 名称 [--video MV路径] [--lyrics 文本|--file 歌词文件] [--folder 分组]
  project open --project ID|名称
  video import --project ID --path MV路径
  video relocate --project ID --path MV路径
  lyrics set --project ID (--text 正文|--file 歌词文件) [--title 歌名]
  subtitles import --project ID --path 字幕文件
  instrumental import --project ID --path 伴奏文件
  generate --project ID [--align true|false] [--smart-alignment true|false] [--vocal-location true|false] [--mora-alignment true|false] [--mora-mode guarded|direct] [--audio separate|original|imported] [--model 模型]
  review show --project ID
  review settings --describe
  review settings --project ID [--generation-id ID --revision 校对版本 (--patch JSON|--file 局部设置.json)]
  review preview --project ID --at-ms 毫秒
  review apply --project ID --file 校对稿.json
  export video --project ID --out 成片.mp4 [--allow-unreviewed]
  export sidecar --project ID --kind ass|srt|instrumental --out 文件
  mcp

只改画面或音轨时先读 review settings，再带返回的 generationId 和 revision 提交局部设置。
例如 --patch '{"fillLeadMs":-100,"holdMs":800,"style":{"fontSizePx":60}}'。fillLeadMs 负值延后，正值提前，0 同步。生成和校对时间使用微秒，变色偏移、提前及停留使用毫秒。
review preview 只计算该时刻的字幕，不播放或重新听写。大屏预览按 T，全屏按 F，均不影响导出。
review apply 接收 review show 输出的 value.review，保留逐句 ID、词时间、已锁定和已确认内容。
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') { flags.help = true; continue; }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
      continue;
    }
    positional.push(token);
  }
  return {positional, flags};
}

function commandOf(positional) {
  if (!positional.length) return 'status';
  if (positional[0] === 'project' || positional[0] === 'video' || positional[0] === 'lyrics'
      || positional[0] === 'subtitles' || positional[0] === 'instrumental'
      || positional[0] === 'review' || positional[0] === 'export') {
    if (!positional[1]) throw new Error('请写出完整命令，例如 project list');
    return positional[0] + '.' + positional[1];
  }
  return positional[0];
}

function boolFlag(value, fallback) {
  if (value === undefined) return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error('布尔选项只能是 true 或 false');
}

async function argsFor(command, flags) {
  const args = {project: flags.project, path: flags.path, out: flags.out, kind: flags.kind, title: flags.title, folder: flags.folder, file: flags.file, text: flags.text};
  if (command === 'project.create') {
    args.video = flags.video;
    if (flags.file) args.lyrics = await readFile(path.resolve(flags.file), 'utf8');
    else if (typeof flags.lyrics === 'string') args.lyrics = flags.lyrics;
  }
  if (command === 'generate') {
    args.align = boolFlag(flags.align, true);
    args.moraMode = flags['mora-mode'];
    args.moraAlignment = boolFlag(flags['mora-alignment'],undefined);
    args.vocalLocation = boolFlag(flags['vocal-location'], undefined);
    args.smartAlignment = boolFlag(flags['smart-alignment'], undefined);
    args.audio = flags.audio;
    args.model = flags.model;
  }
  if (command === 'review.settings') {
    if (flags.patch!==undefined && flags.file!==undefined) throw new Error('请只提供 --patch 或 --file');
    if (flags.patch!==undefined || flags.file!==undefined) {
      if (typeof flags['generation-id']!=='string' || typeof flags.revision!=='string' || !/^\d+$/.test(flags.revision))
        throw new Error('请用 --generation-id 和 --revision 提供当前校对版本');
      args.generationId = flags['generation-id'];
      args.revision = Number(flags.revision);
      args.patch = JSON.parse(flags.file!==undefined ? await readFile(path.resolve(flags.file),'utf8') : flags.patch);
    } else if (flags['generation-id']!==undefined || flags.revision!==undefined) {
      throw new Error('请提供 --patch 或 --file');
    }
  }
  if (command === 'review.preview') {
    if (typeof flags['at-ms']!=='string' || !/^\d+$/.test(flags['at-ms'])) throw new Error('请用 --at-ms 指定非负整数毫秒');
    args.atMs=Number(flags['at-ms']);
  }
  if (command === 'review.apply') {
    if (!flags.file) throw new Error('请用 --file 提供校对稿 JSON');
    args.review = JSON.parse(await readFile(path.resolve(flags.file), 'utf8'));
  }
  if (command === 'export.video') args.allowUnreviewed = flags['allow-unreviewed'] === true;
  return args;
}

function fail(error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ok: false, error: message}) + '\n');
  process.exitCode = 1;
}

export async function runCli(argv = process.argv.slice(2)) {
  const {positional, flags} = parseArgs(argv);
  if (flags.help || positional[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (positional[0] === 'guide') {
    process.stdout.write(JSON.stringify({ok:true,value:{guide:clientGuide()}})+'\n');
    return;
  }
  if (positional[0] === 'mcp') {
    const {startMcp} = await import('./mcp.mjs');
    await startMcp();
    return;
  }
  const command = commandOf(positional);
  if (command==='review.settings' && flags.describe===true) {
    process.stdout.write(JSON.stringify({ok:true,value:{settingsSchema,previewGuide}},null,2)+'\n');
    return;
  }
  const args = await argsFor(command, flags);
  const root = defaultRoot();
  const base = defaultBase(root);
  const onProgress = value => process.stderr.write(JSON.stringify({progress: value}) + '\n');

  if (await guiAlive(base)) {
    const control = await waitForControl(base);
    if (!control) throw new Error('seiko 窗口已打开，但控制接口还没准备好，请稍后再试');
    const result = await callControl(control, command, args, onProgress);
    process.stdout.write(JSON.stringify({ok: true, value: result}, null, 2) + '\n');
    return;
  }

  const studio = new Studio({root, base, onProgress});
  const result = await runStudioCommand(studio, command, args);
  process.stdout.write(JSON.stringify({ok: true, value: result}, null, 2) + '\n');
}

const launched = process.argv[1] && (
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  || path.basename(process.argv[1]) === 'seiko.mjs'
);
if (launched) runCli().catch(fail);
