const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');

test('connection settings stay disabled until persisted configuration is loaded',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'../settings.html'),'utf8');
  assert.match(html,/<fieldset[^>]*id="connection-fields"[^>]*disabled/);
  assert.match(html,/<button[^>]*id="export-enrollment"/);
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const handlers={};
  let importResult={error:'接入文件缺少必填字段：schema'};
  const elements={
    '#settings':{elements:{mode:{value:'local'}},addEventListener:(name,fn)=>{handlers[name]=fn;}},
    '#connection-fields':{disabled:true},'#url':{value:'',disabled:true},
    '#error':{textContent:''},'#save':{disabled:false},
    '#access-status':{textContent:''},
    '#enrollment-status':{textContent:''},
    '#export-enrollment':{disabled:false,addEventListener:(_name,fn)=>{handlers.enrollment=fn;}},
    '#import-access':{disabled:false,addEventListener:(name,fn)=>{handlers[name]=fn;}}
  };
  const context={document:{querySelector:selector=>elements[selector]},window:{connectionSettings:{read:()=>pending,importAccess:async()=>importResult,
    exportEnrollment:async()=>({harnessId:'harness:'+'a'.repeat(32)})}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../settings.js'),'utf8'),context);
  assert.equal(elements['#connection-fields'].disabled,true);
  resolve({mode:'remote',url:'https://sidecar.example.com'});
  await pending;
  await Promise.resolve();
  assert.equal(elements['#connection-fields'].disabled,false);
  assert.equal(elements['#settings'].elements.mode.value,'remote');
  assert.equal(elements['#url'].value,'https://sidecar.example.com');
  assert.equal(elements['#url'].disabled,false);
  await handlers.click();
  assert.equal(elements['#error'].textContent,importResult.error);
  assert.equal(elements['#access-status'].textContent,'未导入接入授权');
  importResult={configured:true};
  await handlers.click();
  assert.equal(elements['#error'].textContent,'');
  assert.equal(elements['#access-status'].textContent,'已导入接入授权');
  await handlers.enrollment();
  assert.equal(elements['#enrollment-status'].textContent,'已导出：harness:'+'a'.repeat(32));
});

test('invitation login submits once, retries after failure and clears the code after success',async()=>{
  const elements=new Map();
  const make=id=>{
    const element={value:'',textContent:'',disabled:true,focus(){},addEventListener(name,handler){this[name]=handler;}};
    elements.set(id,element);
    return element;
  };
  const settings=make('#settings');settings.elements={mode:{value:'ecs'}};
  for(const id of ['#connection-fields','#url','#error','#save','#login-status','#login-error'])make(id);
  const form=make('#login'),input=make('#invite-code'),button=make('#login-submit');
  let complete,calls=[];
  const ui={read:async()=>({mode:'ecs',ecsConfigured:false}),login(code){calls.push(code);return new Promise(resolve=>{complete=resolve;});}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../settings.js'),'utf8'),{document:{querySelector:id=>elements.get(id)},window:{connectionSettings:ui}});
  await Promise.resolve();
  input.value=' synthetic-code ';
  const event={preventDefault(){}};
  const first=form.submit(event);
  await form.submit(event);
  assert.deepEqual(calls,['synthetic-code']);
  assert.equal(button.disabled,true);
  complete({error:'邀请码无效'});
  await first;
  assert.equal(button.disabled,false);
  assert.equal(elements.get('#login-error').textContent,'邀请码无效');
  const second=form.submit(event);
  complete({ok:true});
  await second;
  assert.equal(input.value,'');
  assert.match(elements.get('#login-status').textContent,/登录成功/);
});
