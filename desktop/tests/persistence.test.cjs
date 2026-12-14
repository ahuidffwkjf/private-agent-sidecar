const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {test}=require('node:test');
const {writePrivateJson}=require('../persistence.cjs');

function fixture(t,code,platform='win32'){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'sidecar-persistence-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const io={...fs};
  if(code)io.renameSync=()=>{throw Object.assign(new Error(code),{code});};
  return {directory,io,platform};
}

test('private JSON uses rename normally and keeps only the final file',t=>{
  const f=fixture(t);
  const filename=path.join(f.directory,'connection.json');
  writePrivateJson(filename,{mode:'ecs'},f);
  assert.deepEqual(JSON.parse(fs.readFileSync(filename)),{mode:'ecs'});
  assert.deepEqual(fs.readdirSync(f.directory),['connection.json']);
  if(process.platform!=='win32')assert.equal(fs.statSync(filename).mode&0o777,0o600);
});

test('Windows EXDEV fallback imports and replaces JSON without leaving a temp file',t=>{
  const f=fixture(t,'EXDEV');
  for(const name of ['ecs-access.private.json','connection.json']){
    const filename=path.join(f.directory,name);
    writePrivateJson(filename,{test:'first'},f);
    assert.deepEqual(JSON.parse(fs.readFileSync(filename)),{test:'first'});
    writePrivateJson(filename,{test:'replacement'},f);
    assert.deepEqual(JSON.parse(fs.readFileSync(filename)),{test:'replacement'});
  }
  assert.deepEqual(fs.readdirSync(f.directory).sort(),['connection.json','ecs-access.private.json']);
});

test('failed Windows fallback restores the existing file and removes staging',t=>{
  const f=fixture(t,'EXDEV');
  const filename=path.join(f.directory,'ecs-access.private.json');
  fs.writeFileSync(filename,'{"test":"original"}');
  f.io.copyFileSync=(from,to,flags)=>{
    if(to===filename&&from.endsWith('.tmp')){
      fs.writeFileSync(to,'partial');
      throw Object.assign(new Error('disk full'),{code:'ENOSPC'});
    }
    fs.copyFileSync(from,to,flags);
  };
  assert.throws(()=>writePrivateJson(filename,{test:'replacement'},f),{code:'ENOSPC'});
  assert.deepEqual(JSON.parse(fs.readFileSync(filename)),{test:'original'});
  assert.deepEqual(fs.readdirSync(f.directory),['ecs-access.private.json']);
});

test('unrelated rename failures and non-Windows EXDEV errors are not bypassed',t=>{
  for(const [code,platform] of [['EACCES','win32'],['EXDEV','linux']]){
    const f=fixture(t,code,platform);
    const filename=path.join(f.directory,'connection.json');
    assert.throws(()=>writePrivateJson(filename,{mode:'ecs'},f),{code});
    assert.deepEqual(fs.readdirSync(f.directory),[]);
  }
});
