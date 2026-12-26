import {homedir} from 'node:os';
import path from 'node:path';
import {constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readlinkSync, renameSync, rmSync, symlinkSync} from 'node:fs';
import {ASR_MODELS} from '../shared/models.mjs';

// The model cache is per user. Projects, settings and keychain data stay separate.
export function modelDirectory({env=process.env, platform=process.platform, home=homedir(), appData}={}) {
  if (env.KANA_MODEL_DIR) return path.resolve(env.KANA_MODEL_DIR);
  if (env.KANA_DESKTOP_DATA) return path.resolve(env.KANA_DESKTOP_DATA,'models');
  const base=appData || (platform==='darwin' ? path.join(home,'Library','Application Support')
    : platform==='win32' ? env.APPDATA || path.join(home,'AppData','Roaming')
    : env.XDG_CONFIG_HOME || path.join(home,'.config'));
  return path.join(base,'seiko','models');
}

function directory(file) {
  return lstatSync(file,{throwIfNoEntry:false})?.isDirectory();
}

// Preserve Hugging Face's relative snapshot -> blob links. Never walk outside
// the old cache or point the new store back into a checkout that may disappear.
function importTree(source, dest, root=source) {
  for (const entry of readdirSync(source,{withFileTypes:true})) {
    if (entry.name.endsWith('.incomplete') || entry.name.startsWith('.')) continue;
    const from=path.join(source,entry.name), to=path.join(dest,entry.name);
    if (entry.isDirectory()) {
      mkdirSync(to,{mode:0o700});
      importTree(from,to,root);
    } else if (entry.isSymbolicLink()) {
      const target=readlinkSync(from);
      const resolved=path.resolve(source,target);
      if (path.isAbsolute(target) || path.dirname(resolved)!==path.join(root,'blobs') ||
          !directory(path.join(root,'blobs')) || !lstatSync(resolved).isFile())
        throw new Error('模型缓存含无效链接');
      try {symlinkSync(target,to);}
      catch {linkSync(resolved,to);}
    } else if (entry.isFile()) {
      // Share immutable weights on the same volume. Small mutable metadata
      // must be independent so newer tools cannot change old cache entries.
      if (lstatSync(from).size>=1024*1024) {
        try {linkSync(from,to);continue;} catch { /* different volumes */ }
      }
      copyFileSync(from,to,constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  }
}

export function adoptLegacyModels(legacy, shared) {
  if (path.resolve(legacy)===path.resolve(shared) || !directory(legacy)) return;
  const repos=ASR_MODELS.flatMap(m=>m.aliases.map(repo=>'asr/models--'+repo.replace('/','--')));
  for (const name of ['separator','sofa',...repos]) {
    const src=path.join(legacy,name), dest=path.join(shared,name);
    if (!directory(path.dirname(src)) || !directory(src) || existsSync(dest)) continue;
    const parent=path.dirname(dest);
    mkdirSync(parent,{recursive:true,mode:0o700});
    if (!directory(parent)) continue;
    const temp=mkdtempSync(path.join(parent,'.seiko-import-'));
    try {
      importTree(src,temp);
      if (!existsSync(dest)) renameSync(temp,dest);
    } finally {rmSync(temp,{recursive:true,force:true});}
  }
}

export function configureModels(root,{packaged=false, appData, env=process.env}={}) {
  const shared=modelDirectory({appData,env});
  if (!packaged && !env.KANA_MODEL_DIR && !env.KANA_DESKTOP_DATA) {
    const legacy=path.join(root,'.local/models');
    try {adoptLegacyModels(legacy,shared);}
    catch (error) {
      console.warn('旧模型缓存未能完整迁移，本次继续使用源码缓存',error.code);
      env.KANA_MODEL_DIR=legacy;
      return;
    }
  }
  env.KANA_MODEL_DIR=shared;
}
