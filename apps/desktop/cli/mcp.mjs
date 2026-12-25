/**
 * seiko 的 MCP 服务。通过 stdin/stdout 上的 JSON-RPC 暴露与命令行相同的工具。
 *
 * 启动：`node apps/desktop/cli/seiko.mjs mcp`
 * 协议：MCP 2024-11-05，只实现 initialize / tools/list / tools/call / ping。
 * 不引入额外依赖，避免桌面端再装一套 MCP SDK。
 */

import {readFileSync} from 'node:fs';
import {Studio, defaultBase, defaultRoot, runStudioCommand} from '../electron/studio.mjs';
import {callControl, guiAlive, waitForControl} from './control-client.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const TOOLS = [
  {name: 'status', description: '查看项目库或单个项目的当前状态、生成结果和校对问题。', inputSchema: {type: 'object', properties: {project: {type: 'string', description: '项目编号或名称，省略则列出整个库'}}}},
  {name: 'project_list', description: '列出项目和分组文件夹。', inputSchema: {type: 'object', properties: {}}},
  {name: 'project_create', description: '新建项目。可同时导入 MV 和歌词。', inputSchema: {type: 'object', properties: {title: {type: 'string'}, video: {type: 'string'}, lyrics: {type: 'string'}, folder: {type: 'string'}}}},
  {name: 'project_open', description: '打开项目并返回当前草稿。', inputSchema: {type: 'object', properties: {project: {type: 'string'}}, required: ['project']}},
  {name: 'video_import', description: '给项目导入并检测本地 MV。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'video_relocate', description: '原 MV 被移动后，重新定位文件。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'lyrics_set', description: '写入歌词正文。可用 text 或 file。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, text: {type: 'string'}, file: {type: 'string'}, title: {type: 'string'}}, required: ['project']}},
  {name: 'subtitles_import', description: '导入 SRT / LRC / ASS 时间轴。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'instrumental_import', description: '导入与 MV 等长的自备伴奏。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'generate', description: '生成平假名、可选对齐和伴奏。结果仍需校对。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, align: {type: 'boolean'}, audio: {type: 'string'}, model: {type: 'string'}}, required: ['project']}},
  {name: 'review_show', description: '打开校对稿，返回逐句内容和时间问题。', inputSchema: {type: 'object', properties: {project: {type: 'string'}}, required: ['project']}},
  {name: 'review_apply', description: '保存一整份校对稿。必须带当前 revision。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, review: {type: 'object'}}, required: ['project', 'review']}},
  {name: 'export_video', description: '导出带字幕的 MP4 和同名 .ass、.layout.json。默认要求逐句确认，任一文件已存在时请换名。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, out: {type: 'string'}, allowUnreviewed: {type: 'boolean'}}, required: ['project', 'out']}},
  {name: 'export_sidecar', description: '导出 ASS、SRT 或伴奏，不覆盖已有文件。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, kind: {type: 'string'}, out: {type: 'string'}}, required: ['project', 'kind', 'out']}},
];

const COMMAND = {
  status: 'status',
  project_list: 'project.list',
  project_create: 'project.create',
  project_open: 'project.open',
  video_import: 'video.import',
  video_relocate: 'video.relocate',
  lyrics_set: 'lyrics.set',
  subtitles_import: 'subtitles.import',
  instrumental_import: 'instrumental.import',
  generate: 'generate',
  review_show: 'review.show',
  review_apply: 'review.apply',
  export_video: 'export.video',
  export_sidecar: 'export.sidecar',
};

async function dispatch(command, args) {
  const root = defaultRoot();
  const base = defaultBase(root);
  if (await guiAlive(base)) {
    const control = await waitForControl(base);
    if (!control) throw new Error('seiko 窗口已打开，但控制接口还没准备好，请稍后再试');
    return callControl(control, command, args);
  }
  return runStudioCommand(new Studio({root, base}), command, args);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function handle(message) {
  if (message.method === 'initialize') {
    const requested = message.params?.protocolVersion;
    send({jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: PROTOCOL_VERSIONS.has(requested) ? requested : '2025-06-18',
      capabilities: {tools: {}},
      serverInfo: {name: 'seiko', version: VERSION},
    }});
    return;
  }
  if (message.method === 'notifications/initialized' || message.method === 'initialized') return;
  if (message.method === 'ping') {
    send({jsonrpc: '2.0', id: message.id, result: {}});
    return;
  }
  if (message.method === 'tools/list') {
    send({jsonrpc: '2.0', id: message.id, result: {tools: TOOLS}});
    return;
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    const command = COMMAND[name];
    if (!command) {
      send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: '未知工具：' + name}});
      return;
    }
    try {
      const value = await dispatch(command, message.params?.arguments || {});
      send({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text: JSON.stringify(value, null, 2)}]}});
    } catch (error) {
      send({jsonrpc: '2.0', id: message.id, result: {isError: true, content: [{type: 'text', text: error.message || '操作失败'}]}});
    }
    return;
  }
  if (message.id !== undefined) send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: '不支持的方法'}});
}

export async function startMcp() {
  let buffer = '';
  let chain = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        send({jsonrpc: '2.0', error: {code: -32700, message: 'JSON 无法解析'}});
        continue;
      }
      chain = chain.then(() => handle(message)).catch(error => {
        if (message.id !== undefined) send({jsonrpc: '2.0', id: message.id, error: {code: -32603, message: error.message || '操作失败'}});
      });
    }
  });
  await new Promise(resolve => process.stdin.on('end', resolve));
  await chain;
}
