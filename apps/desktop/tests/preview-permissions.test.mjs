import test from 'node:test';
import assert from 'node:assert/strict';
import {installPreviewPermissions} from '../electron/preview-permissions.mjs';

test('fullscreen is limited to the active local editor main frame',()=>{
  const url='file:///app/ui/index.html';
  let request;
  const editor={getURL:()=>url,isDestroyed:()=>false,session:{setPermissionRequestHandler:handler=>{request=handler;}}};
  installPreviewPermissions(editor,url);
  const main={isMainFrame:true,requestingUrl:url};
  function allowed(sender,permission,details){
    const answers=[];
    request(sender,permission,value=>answers.push(value),details);
    assert.equal(answers.length,1);
    return answers[0];
  }
  assert.equal(allowed(editor,'fullscreen',main),true);
  for(const permission of ['automatic-fullscreen','media','display-capture','notifications','openExternal'])
    assert.equal(allowed(editor,permission,main),false);
  assert.equal(allowed({...editor},'fullscreen',main),false);
  assert.equal(allowed(editor,'fullscreen',{...main,isMainFrame:false}),false);
  assert.equal(allowed(editor,'fullscreen',{...main,requestingUrl:url+'?other'}),false);
  assert.equal(allowed(editor,'fullscreen',undefined),false);
  editor.getURL=()=> 'file:///app/other.html';
  assert.equal(allowed(editor,'fullscreen',main),false);
  editor.getURL=()=>url;
  editor.isDestroyed=()=>true;
  assert.equal(allowed(editor,'fullscreen',main),false);
});
