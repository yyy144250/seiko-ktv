import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {configureModels,modelDirectory} from '../electron/model-store.mjs';
import {ensureLocalModels} from '../electron/model-download.mjs';
import {SOFA_MODEL,DEFAULT_ASR_MODEL,SEPARATOR_MODEL} from '../shared/models.mjs';

test('source, packaged and CLI share models, with explicit overrides isolated',t=>{
  const root=mkdtempSync(path.join(tmpdir(),'seiko-store-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const appData=path.join(root,'appdata');
  assert.equal(modelDirectory({env:{APPDATA:appData},platform:'win32'}),path.join(appData,'seiko','models'));
  assert.equal(modelDirectory({env:{},platform:'darwin',home:root}),path.join(root,'Library/Application Support/seiko/models'));
  const legacy=path.join(root,'.local/models');
  const shared=path.join(appData,'seiko/models');
  const repo='asr/models--mlx-community--whisper-large-v3-turbo';
  const write=(file,data)=>{mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,data);};
  write(path.join(legacy,repo,'blobs/weights'),Buffer.alloc(1100000,42));
  write(path.join(legacy,repo,'refs/main'),'v1');
  write(path.join(shared,'separator/already.onnx'),'keep');
  write(path.join(legacy,'separator/already.onnx'),'never overwrite');
  if (process.platform!=='win32') {
    mkdirSync(path.join(legacy,repo,'snapshots/v1'),{recursive:true});
    symlinkSync('../../blobs/weights',path.join(legacy,repo,'snapshots/v1/weights'));
  }
  for (const packaged of [false,true,false]) {
    const env={};
    configureModels(root,{appData,env,packaged});
    assert.equal(env.KANA_MODEL_DIR,shared);
    assert.equal(readFileSync(path.join(shared,'separator/already.onnx'),'utf8'),'keep');
    assert.equal(readFileSync(path.join(shared,repo,'refs/main'),'utf8'),'v1');
  }
  const stat=base=>statSync(path.join(base,repo,'blobs/weights'));
  assert.equal(stat(legacy).ino,stat(shared).ino);
  if (process.platform!=='win32') assert.equal(statSync(path.join(shared,repo,'snapshots/v1/weights')).ino,stat(shared).ino);
  const custom={KANA_MODEL_DIR:root};
  configureModels(root,{appData,env:custom});
  assert.equal(custom.KANA_MODEL_DIR,root);
});

function installFixture() {
  const installed=new Set([DEFAULT_ASR_MODEL]);
  const calls=[];
  const ctrl=new AbortController();
  const options={signal:ctrl.signal,progress:()=>{},confirm:async()=>true,
    run:async(script,args,signal,opts)=>{
      assert.equal(script,'manage_models.py');
      assert.equal(signal,ctrl.signal);
      calls.push([args[0],args[2],!!opts?.allowNetwork]);
      if(args[0]==='install') installed.add(args[2]);
      return JSON.stringify({models:[...installed].map(id=>({id,installed:true}))});
    }};
  return {options,calls,ctrl};
}

test('one consent installs just the missing models and then continues offline',async()=>{
  const {options,calls}=installFixture();
  const prompts=[];
  options.confirm=async items=>{prompts.push(items.map(m=>m.id));return true;};
  const requested=[DEFAULT_ASR_MODEL,SEPARATOR_MODEL,SOFA_MODEL,SOFA_MODEL];
  await ensureLocalModels(requested,options);
  await ensureLocalModels(requested,options);
  assert.deepEqual(prompts,[[SEPARATOR_MODEL,SOFA_MODEL]]);
  assert.deepEqual(calls,[['list',undefined,false],['install',SEPARATOR_MODEL,true],['install',SOFA_MODEL,true],['list',undefined,false]]);
});

test('cancel, invalid id and failed installation never start the next step',async()=>{
  const {options,calls,ctrl}=installFixture();
  await assert.rejects(ensureLocalModels(['bad'],options),/未知/);
  await assert.rejects(ensureLocalModels([SOFA_MODEL],{...options,confirm:async()=>false}),/已取消/);
  assert.equal(calls.length,1);
  await assert.rejects(ensureLocalModels([SOFA_MODEL],{...options,run:async()=>'{"models":[]}'}),/校验失败/);
  await assert.rejects(ensureLocalModels([SOFA_MODEL,SEPARATOR_MODEL],{...options,confirm:async()=>{ctrl.abort();return true;}}),{name:'AbortError'});
  assert.ok(calls.every(([action])=>action==='list'));
});
