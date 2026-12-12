import assert from 'node:assert/strict';
import test from 'node:test';
import {installDesktopToolbar,toolbarScope} from '../src/chemistry_agent/web/desktop-chrome.mjs';

test('the scope menu carries labels and opaque identifiers separately',()=>{
  const select={disabled:false,labels:[{textContent:'按对话筛选'}],options:[
    {value:"a'中文",label:'CO oxidation',selected:true,disabled:false},
    {value:"b",label:'Disabled',selected:false,disabled:true},
    {value:"internal",label:'Hidden',hidden:true},
  ]};
  const state=toolbarScope(select);
  assert.equal(state.label,'按对话筛选');
  assert.deepEqual(state.choices.map(item=>[item.value,item.checked,item.disabled]),[["a'中文",true,false],['b',false,true]]);
  assert.equal(toolbarScope({...select,options:[]}).disabled,true);
  assert.equal(toolbarScope({...select,disabled:true}).disabled,true);
});

test('ordinary browsers keep the in-page controls',()=>{
  globalThis.document={documentElement:{dataset:{}}};
  globalThis.window={};
  window.top=window;
  try {
    assert.equal(installDesktopToolbar({},()=> 'chat'),null);
    window.webkit={messageHandlers:{chemDesktop:{}}};
    assert.equal(installDesktopToolbar({},()=> 'chat'),null);
    assert.equal(document.documentElement.dataset.nativeToolbar,undefined);
  } finally {delete globalThis.document;delete globalThis.window;}
});
