import {mkdir,readFile,writeFile,rename,readdir,stat,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export async function writeWorkspace(storage,state,name='workspace') {
  await mkdir(storage,{recursive:true});
  const file=path.join(storage,`${name}.json`),temp=path.join(storage,`state-${randomUUID()}.tmp`);
  try {
    const previous=await readFile(file);
    JSON.parse(previous.toString());
    const backup=path.join(storage,`${name}.backup.tmp`);
    await writeFile(backup,previous,{mode:0o600});await rename(backup,path.join(storage,`${name}.backup.json`));
  } catch(error){if(error.code!=='ENOENT')throw error;}
  await writeFile(temp,JSON.stringify(state,null,2),{mode:0o600});await rename(temp,file);
}
export async function loadWorkspace(storage,name='workspace') {
  try {return {state:JSON.parse(await readFile(path.join(storage,`${name}.json`),'utf8')),recovered:false};}
  catch(error) {
    if(error.code==='ENOENT')throw error;
    const state=JSON.parse(await readFile(path.join(storage,`${name}.backup.json`),'utf8'));
    // Preserve the corrupt bytes for recovery rather than overwrite them.
    await rename(path.join(storage,`${name}.json`),path.join(storage,`${name}.corrupt-${randomUUID()}.json`));
    return {state,recovered:true};
  }
}
async function bytes(directory) {
  let size=0;
  for(const entry of await readdir(directory,{withFileTypes:true})) {
    if(entry.isSymbolicLink())continue;
    const file=path.join(directory,entry.name);
    size+=entry.isDirectory()?await bytes(file):(await stat(file)).size;
  }
  return size;
}
// Keep generations/reviews/exports/models. Only ephemeral source fetches,
// transcription jobs and unapplied refinement proposals are removable here.
export async function temporaryCache(storage,clear=false) {
  let total=0,count=0;
  for(const name of ['jobs','sources','refinements']) {
    const folder=path.join(storage,name);
    try {if((await lstat(folder)).isSymbolicLink())continue;total+=await bytes(folder);count++;if(clear)await rm(folder,{recursive:true});}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return {bytes:total,folders:count,cleared:clear};
}
