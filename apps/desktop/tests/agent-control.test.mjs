// 覆盖：无界面工作室、命令行 JSON、MCP 工具列表，以及窗口控制服务的鉴权。
// 这些测试不启动 Electron 窗口。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Studio, publicSong, runStudioCommand, textDigest} from '../electron/studio.mjs';
import {startControlServer} from '../electron/control.mjs';
import {callControl, guiAlive, waitForControl} from '../cli/control-client.mjs';
import {blank} from '../electron/library.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const cli = path.join(desktop, 'cli/seiko.mjs');

async function tempBase() {
  return mkdtemp(path.join(os.tmpdir(), 'seiko-agent-'));
}

function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: desktop,
      env: {...process.env, ...env},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({code, stdout, stderr}));
  });
}

test('public song view hides local video paths', () => {
  const view = publicSong({
    ...blank(),
    projectId: 'id',
    projectName: '歌',
    video: {id: 'v', name: 'mv.mp4', path: '/secret/mv.mp4', metadata: {durationUs: 1}},
  });
  assert.equal(view.video.path, undefined);
  assert.equal(view.video.name, 'mv.mp4');
  assert.equal(JSON.stringify(view).includes('/secret/mv.mp4'), false);
});

test('studio can create, list, open and write lyrics without a window', async () => {
  const base = await tempBase();
  const studio = new Studio({base, root: path.resolve(desktop, '../..')});
  const created = await runStudioCommand(studio, 'project.create', {title: '幻世的尽头', lyrics: '春が来る\n夜が明ける'});
  assert.equal(created.name, '幻世的尽头');
  assert.equal(created.text, '春が来る\n夜が明ける');
  assert.equal(created.video, null);
  const listed = await runStudioCommand(studio, 'project.list');
  assert.equal(listed.items.length, 1);
  const opened = await runStudioCommand(studio, 'project.open', {project: '幻世的尽头'});
  assert.equal(opened.id, created.id);
  const updated = await runStudioCommand(studio, 'lyrics.set', {project: created.id, text: '新しい歌詞', title: '新标题'});
  assert.equal(updated.text, '新しい歌詞');
  assert.equal(updated.title, '新标题');
  const status = await runStudioCommand(studio, 'status', {project: created.id});
  assert.equal(status.revision >= 1, true);
});

test('cli prints JSON for status and project create', async () => {
  const base = await tempBase();
  const env = {KANA_DESKTOP_DATA: base};
  const created = await runNode([cli, 'project', 'create', '--title', 'CLI歌', '--lyrics', 'テスト'], env);
  assert.equal(created.code, 0, created.stderr);
  const body = JSON.parse(created.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.value.name, 'CLI歌');
  assert.equal(body.value.text, 'テスト');
  const status = await runNode([cli, 'status'], env);
  assert.equal(status.code, 0, status.stderr);
  const listed = JSON.parse(status.stdout);
  assert.equal(listed.ok, true);
  assert.equal(listed.value.projects, 1);
  const missing = await runNode([cli, 'project', 'open', '--project', '没有这首'], env);
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stderr).ok, false);
});

async function reviewFixture(base) {
  const studio = new Studio({base});
  const song = await studio.create({title:'预览',lyrics:'青い空'});
  const {folder,state} = await studio.load(song.id);
  state.video = {id:'video',name:'a.mp4',path:path.join(base,'a.mp4'),metadata:{durationUs:12000000,width:1280,height:720}};
  state.generation = {id:randomUUID(),status:'needs-review',videoId:'video',textDigest:textDigest(state.text),
    artifacts:[],lines:[{id:'line',surface:state.text,readings:[{start:0,end:1,reading:'あお'}],
      timing:{startUs:4100000,endUs:6100000,words:[{text:state.text,startUs:4100000,endUs:6100000}]}}]};
  await studio.save(folder,state);
  const {review} = await studio.reviewShow(song.id);
  Object.assign(review.lines[0],{confirmed:true,startLocked:true,readingsConfirmed:true});
  const saved = await studio.reviewApply(song.id,review);
  return {studio,project:song.id,review:saved.review};
}

test('settings update only the requested fields and reject stale, locked or invalid input',async()=>{
  const base=await tempBase();
  const {studio,project,review}=await reviewFixture(base);
  const args={project,generationId:review.generationId,revision:review.revision};
  for(const patch of [{},{style:{}},{layout:'wrong'},{holdMs:1600},{fillLeadMs:15},{fillLeadMs:210},{fillLeadMs:-210},{countdown:'false'},{lines:[]},
    {style:{frame:'custom',frameHeight:901}},{style:{frameHeight:900}},{style:{fontSizePx:47}},{style:{fontSizePx:145}},
    {style:{rubyColor:'red'}},{audio:'instrumental'},{wide:true}])
    await assert.rejects(runStudioCommand(studio,'review.settings',{...args,patch}));
  const patch={holdMs:800,countdown:false,style:{frame:'custom',frameWidth:1280,frameHeight:960,fontSizePx:70}};
  await assert.rejects(studio.reviewSettings(project,{...args,patch,generationId:'other'}),/版本/);
  const changed=await runStudioCommand(studio,'review.settings',{...args,patch});
  assert.deepEqual(changed.framePixels,{width:1280,height:960});
  assert.equal(changed.settings.style.rubySizePx,33);
  assert.equal(changed.settings.style.textColor,review.style.textColor);
  assert.equal(changed.revision,review.revision+1);
  assert.deepEqual((await studio.reviewShow(project)).review.lines,review.lines);
  await assert.rejects(studio.reviewSettings(project,{...args,patch}),/版本/);
  await assert.rejects(studio.reviewPreview(project,12001),/范围/);
  assert.equal((await studio.reviewPreview(project,4500)).visible[0].fillSource,'words');
  const env={KANA_DESKTOP_DATA:base};
  const result=await runNode([cli,'review','settings','--project',project,'--generation-id',args.generationId,
    '--revision',String(changed.revision),'--patch',JSON.stringify({holdMs:0})],env);
  assert.equal(result.code,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).value.settings.holdMs,0);
  const preview=await runNode([cli,'review','preview','--project',project,'--at-ms','6150'],env);
  assert.deepEqual(JSON.parse(preview.stdout).value.visible,[]);
});

test('mcp initialize, lists tools, and can read status', async t => {
  const base = await tempBase();
  const child = spawn(process.execPath, [cli, 'mcp'], {
    cwd: desktop,
    env: {...process.env, KANA_DESKTOP_DATA: base},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(()=>child.stdin.end());
  const replies = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) replies.push(JSON.parse(line));
  });
  const waitFor = id => new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const found = replies.find(item => item.id === id);
      if (found) { clearInterval(timer); resolve(found); }
      else if (Date.now() - start > 8000) { clearInterval(timer); reject(new Error('MCP 没有返回 id ' + id)); }
    }, 20);
  });
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '0'}}}) + '\n');
  const initialized = await waitFor(1);
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.equal(initialized.result.serverInfo.name, 'seiko');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list'}) + '\n');
  const listed = await waitFor(2);
  assert.equal(listed.result.tools.some(tool => tool.name === 'generate'), true);
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'status', arguments: {}}}) + '\n');
  const status = await waitFor(3);
  assert.equal(status.result.isError, undefined);
  assert.match(status.result.content[0].text, /"projects": 0/);
  const tools=Object.fromEntries(listed.result.tools.map(tool=>[tool.name,tool]));
  assert.equal(tools.review_settings.inputSchema.properties.patch.properties.holdMs.default,600);
  assert.equal(tools.review_settings.inputSchema.properties.patch.properties.fillLeadMs.default,0);
  assert.match(initialized.result.instructions,/client_guide/);
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:10,method:'tools/call',params:{name:'client_guide',arguments:{}}})+'\n');
  const guide=(await waitFor(10)).result.content[0].text;
  const cliGuide=await runNode([cli,'guide'],{KANA_DESKTOP_DATA:base});
  assert.equal(JSON.parse(cliGuide.stdout).value.guide,guide);
  for(const key of Object.keys(tools))assert.ok(guide.includes(key),key);
  assert.match(guide,/fillLeadMs/);
  assert.equal(tools.generate.inputSchema.properties.smartAlignment.type,'boolean');
  const {project}=await reviewFixture(base);
  async function call(id,name,args){
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{project,...args}}})+'\n');
    const {result}=await waitFor(id);
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const {generationId,revision}=await call(4,'review_settings',{});
  const before=await call(5,'review_preview',{atMs:6850});
  assert.deepEqual(before.visible,[]);
  const changed=await call(6,'review_settings',{generationId,revision,patch:{holdMs:800,fillLeadMs:150,style:{position:'top'}}});
  assert.equal(changed.settings.style.position,'top');
  assert.equal(changed.settings.fillLeadMs,150);
  const upcoming=(await call(9,'review_preview',{atMs:4050})).visible[0];
  assert.equal(upcoming.phase,'upcoming');
  assert.equal(upcoming.fillLeadMs,150);
  assert.equal(upcoming.startUs,4100000);
  assert.equal(changed.revision,revision+1);
  assert.equal((await call(7,'review_preview',{atMs:6850})).visible[0].phase,'finished');
  assert.equal((await call(8,'review_preview',{atMs:2000})).countdown.remaining,3);
  const delayed=await call(11,'review_settings',{generationId,revision:changed.revision,patch:{fillLeadMs:-100,holdMs:50}});
  assert.equal(delayed.settings.fillLeadMs,-100);
  const tail=(await call(12,'review_preview',{atMs:6120})).visible[0];
  assert.equal(tail.fillLeadMs,-50);
  assert.equal(tail.phase,'finished');
  assert.equal(tail.endUs,6100000);
  child.stdin.end();
  await new Promise(resolve => child.on('close', resolve));
});

test('control server requires the token and returns command results', async () => {
  const base = await tempBase();
  const server = await startControlServer({
    base,
    dispatch: async (command, args) => ({command, project: args.project || null}),
  });
  try {
    assert.equal(await guiAlive(base), true);
    const control = await waitForControl(base, 500);
    assert.equal(control.port, server.port);
    const denied = await fetch(`http://127.0.0.1:${control.port}/v1/command`, {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer wrong'},
      body: JSON.stringify({command: 'status', args: {}}),
    });
    assert.equal(denied.status, 401);
    const value = await callControl(control, 'status', {project: 'abc'});
    assert.deepEqual(value, {command: 'status', project: 'abc'});
  } finally {
    await server.close();
  }
  assert.equal(await guiAlive(base), false);
});

test('lyrics.set detects pasted LRC and a bad replacement leaves the saved timeline intact',async()=>{
  const studio=new Studio({base:await tempBase()});
  const song=await studio.create({title:'LRC'});
  const {folder,state}=await studio.load(song.id);
  state.video={id:'video',name:'test.mp4',path:'test.mp4',metadata:{durationUs:5_000_000}};
  await studio.save(folder,state);
  const result=await runStudioCommand(studio,'lyrics.set',{project:song.id,text:'[00:01]空\n[00:02]'});
  assert.equal(result.text,'空');
  assert.equal(result.importedSubtitles.cueCount,1);
  await assert.rejects(studio.setLyrics(song.id,{text:'[01:00]月'}),/LRC/);
  const saved=await studio.load(song.id);
  assert.equal(saved.state.importedSubtitles.cues[0].endUs,2_000_000);
});
