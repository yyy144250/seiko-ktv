/**
 * seiko 的 MCP 服务。通过 stdin/stdout 上的 JSON-RPC 暴露与命令行相同的工具。
 *
 * 启动：`node apps/desktop/cli/seiko.mjs mcp`
 * 协议：MCP 2024-11-05，只实现 initialize / tools/list / tools/call / ping。
 * 不引入额外依赖，避免桌面端再装一套 MCP SDK。
 */

import {readFileSync} from 'node:fs';
import {clientGuide} from '../electron/client-guide.mjs';
import {Studio, defaultBase, defaultRoot, runStudioCommand} from '../electron/studio.mjs';
import {callControl, guiAlive, waitForControl} from './control-client.mjs';

import {settingsSchema, previewGuide} from '../electron/review-settings.mjs';
import {ASR_MODELS} from '../shared/models.mjs';

const project = {type:'string', description:'项目编号或唯一名称'};
const generationId = {type:'string', description:'本次生成 ID，来自校对稿'};
const revision = {type:'integer', minimum:0, description:'校对稿版本。与项目版本不同，冲突时重新读取'};
const lineSchema = {type:'object', description:'保持原始出现顺序和 ID。改动相应字段时清除对应确认，不自动确认。', properties:{
  id:{type:'string'}, sourceIds:{type:'array',items:{type:'string'}}, surface:{type:'string'},
  startUs:{type:['integer','null'],description:'演唱开始，微秒，未校准时为 null'},
  endUs:{type:['integer','null'],description:'演唱结束，微秒，不含唱完停留'},
  readings:{type:'array',description:'原文 Unicode 码点区间 [start,end)，有序且不重叠，reading 写平假名',
    items:{type:'object',properties:{start:{type:'integer'},end:{type:'integer'},reading:{type:'string'}},required:['start','end','reading']}},
  mora:{type:'object',description:'只读音拍曲线。不要自行填写。正文、注音或时间改变时失效。'},
  words:{type:'array',description:'模型逐词时间。原样保留，修改正文或时间后移除过期词时间',items:{type:'object'}},
  pairWithNext:{type:'boolean',description:'false 表示本句不与下一句配对'},paragraphBreakBefore:{type:'boolean'},
  startLocked:{type:'boolean'},endLocked:{type:'boolean'},textConfirmed:{type:'boolean'},readingsConfirmed:{type:'boolean'},
  timingConfirmed:{type:'boolean'},confirmed:{type:'boolean',description:'整句人工确认，不根据模型分数自动开启'},
  translation:{type:'string'},chorus:{type:'string'},romaji:{type:'string'},
},required:['id','surface','startUs','endUs','readings','confirmed']};

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const TOOLS = [
  {name:'client_guide',description:'读取 seiko 客户端使用说明、制作流程、参数单位和仅可在窗口完成的操作。无需项目，不读取用户数据。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name: 'status', description: '查看项目库或单个项目的当前状态、生成结果和校对问题。', inputSchema: {type: 'object', properties: {project: {type: 'string', description: '项目编号或名称，省略则列出整个库'}}}},
  {name: 'project_list', description: '列出项目和分组文件夹。', inputSchema: {type: 'object', properties: {}}},
  {name: 'project_create', description: '新建项目。可同时导入 MV 和歌词。', inputSchema: {type: 'object', properties: {title: {type: 'string'}, video: {type: 'string'}, lyrics: {type: 'string'}, folder: {type: 'string'}}}},
  {name: 'project_open', description: '打开项目并返回当前草稿。', inputSchema: {type: 'object', properties: {project: {type: 'string'}}, required: ['project']}},
  {name: 'video_import', description: '给项目导入并检测本地 MV。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'video_relocate', description: '原 MV 被移动后，重新定位文件。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'lyrics_set', description: '用 text 或 file 写入歌词，自动识别 LRC 时间轴、同时间译文和逐词标记。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, text: {type: 'string'}, file: {type: 'string'}, title: {type: 'string'}}, required: ['project']}},
  {name: 'subtitles_import', description: '导入 SRT / LRC / ASS 时间轴。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name: 'instrumental_import', description: '导入与 MV 等长的自备伴奏。', inputSchema: {type: 'object', properties: {project: {type: 'string'}, path: {type: 'string'}}, required: ['project', 'path']}},
  {name:'generate',description:'运行本地词典注音、演唱对齐和音频复核。导入时间优先。readingChanges 有候选来源与评分，待试听项不自动采用。仅改画面请用 review_settings。',
    inputSchema:{type:'object',properties:{project,align:{type:'boolean',default:true,description:'普通歌词开启自动对齐，LRC 开启句内校准。关闭后保留导入时间，无时间时手动校时。'},
      moraMode:{type:'string',enum:['guarded','direct'],description:'开启音拍后，新稿使用稳健模式或直接用 SOFA'},
      moraAlignment:{type:'boolean',description:'生成时用 SOFA 精细对齐日语音拍，需已安装模型和可用的演唱时间'},
      vocalLocation:{type:'boolean',description:'导入时间轴后开启全曲听写定位和逐句对齐，需要 align 为 true。保留已有逐词时间和不可靠的原句时间。'},
      smartAlignment:{type:'boolean',description:'true 实验性分段对齐，false 全曲并复核异常，省略跟随启动配置'},
      audio:{type:'string',enum:['separate','original','imported'],description:'本地分离伴奏、使用原声或导入的伴奏'},
      model:{type:'string',enum:ASR_MODELS.map(m=>m.id)}},required:['project']}},
  {name:'review_settings',description:'只传 project 查看当前设置、成片尺寸、可选音轨和校对版本。修改时带上 generationId、revision、patch。仅更新指定设置，保留逐句内容和确认状态。'+previewGuide,
    inputSchema:{type:'object',properties:{project,generationId,revision,patch:settingsSchema},required:['project'],additionalProperties:false}},
  {name:'review_preview',description:'按已保存时间轴查询某时刻的可见行、假名、倒计时和阶段。upcoming 为提前或配对显示，singing 为演唱区间，finished 为唱完停留或等待同组结束。fillSource 为 direct（直接用 SOFA）、mora（稳健音拍）、words（沿用词时间）、estimated（估算）或 off。fillLeadMs 是该句实际变色偏移毫秒数，负值延后，正值提前，0 同步，phase 仍按演唱时间计算。不会分析音频或移动播放头。',
    inputSchema:{type:'object',properties:{project,atMs:{type:'integer',minimum:0,description:'相对视频开头的毫秒数，例如 2 分 55 秒为 175000'}},required:['project','atMs']}},
  {name:'review_show',description:'读取校对稿 review、时间问题 issues、需试听的时长提示 timingHints 和未确认数量。project.generation.lines 可查原始候选、对齐警告及读音证据。',inputSchema:{type:'object',properties:{project},required:['project']}},
  {name:'review_apply',description:'保存 review_show 返回的完整 review。保留未修改字段和锁定，不使用项目 revision。局部设置请用 review_settings。',
    inputSchema:{type:'object',properties:{project,review:{type:'object',properties:{...settingsSchema.properties,
      style:{...settingsSchema.properties.style,additionalProperties:true},generationId,revision,lines:{type:'array',items:lineSchema}},
      required:['generationId','revision','mode','audio','lines']}},required:['project','review']}},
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
  review_settings: 'review.settings',
  review_preview: 'review.preview',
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
      instructions:'首次使用请先读取 client_guide 了解客户端能力。先确认项目编号。只改显示效果时读取 review_settings 再提交小范围 patch。校对时间用微秒，提前、停留和预览查询用毫秒。不要替用户确认歌词。'+previewGuide,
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
    if(name==='client_guide'){
      send({jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:clientGuide()}]}});
      return;
    }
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
