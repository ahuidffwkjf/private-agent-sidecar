const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const readline=require('node:readline');
const {_electron}=require('playwright-core');

const root=path.resolve(__dirname,'../..');
const report=path.resolve(process.argv[2]||path.join(root,'runs/ecs-invitation-login-local'));

async function main(){
  const started=Date.now(), temp=fs.mkdtempSync(path.join(os.tmpdir(),'sidecar-login-smoke-'));
  const env={...process.env,SIDECAR_SMOKE_DATA_DIR:temp};
  delete env.ELECTRON_RUN_AS_NODE;
  const fixture=spawn(process.env.SIDECAR_TEST_PYTHON||'python3',
    [path.join(root,'scripts/ecs_toy_fixture.py'),'--invitation'],{stdio:['pipe','pipe','inherit']});
  const fixtureExit=once(fixture,'exit');
  const lines=readline.createInterface({input:fixture.stdout});
  const executablePath=process.env.SIDECAR_DESKTOP_EXECUTABLE;
  const launch=()=>_electron.launch({...executablePath?{executablePath}:{args:[path.join(root,'desktop')]},env,timeout:30000});
  let app;
  try{
    const [line]=await Promise.race([once(lines,'line'),fixtureExit.then(()=>{throw Error('TLS fixture exited');})]);
    const ready=JSON.parse(line);
    assert(ready.synthetic===true);
    app=await launch();
    const deadline=Date.now()+15000;
    let page;
    while(!page&&Date.now()<deadline){
      page=app.windows().find(p=>p.url().endsWith('/settings.html'));
      if(!page)await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert(page,'login window did not open');
    const submit=page.getByRole('button',{name:'登录',exact:true});
    const code=page.getByLabel('管理员邀请码');
    await submit.waitFor();
    const hiddenSettings=page.locator('#advanced-settings');
    assert(!(await hiddenSettings.evaluate(el=>el.open)));
    fs.mkdirSync(report,{recursive:true});
    await page.screenshot({path:path.join(report,'login.png')});
    await code.fill('sidecar-invite-v1.Zg');
    await submit.click();
    await page.getByRole('alert').filter({hasText:'邀请码格式无效'}).waitFor();

    // Playwright is attached to one process; intercept relaunch and open the app again below.
    await app.evaluate(({app})=>{app.relaunch=()=>{};});
    const closed=app.waitForEvent('close',{timeout:20000});
    await code.fill(fs.readFileSync(ready.invitation_file,'utf8').trim());
    await submit.click();
    await closed;
    app=null;
    const installed=JSON.parse(fs.readFileSync(path.join(temp,'ecs-access.private.json'),'utf8'));
    assert(installed.schema==='sidecar-ecs-access/2');
    assert(installed.harness_id.startsWith('harness:'));
    app=await launch();
    const workspace=await app.firstWindow();
    await workspace.waitForURL('**/ui?desktop=1&toy=1&online=1',{timeout:30000});
    const identity=await workspace.evaluate(async()=>{
      const result=await fetch('/v1/identity');
      if(!result.ok)throw Error('Failed to read local identity');
      return (await result.json()).agent_id;
    });
    assert('harness:'+identity.slice(6)===installed.harness_id);
    await workspace.getByRole('button',{name:'确认并进入实验',exact:true}).waitFor();
    const checks=['login appears on first launch','invalid invitation stays on login','one action stores bound access and exits',
      'reopen reaches ECS workspace with same identity','experiment consent still required'];
    const result={status:'passed',platform:process.platform,arch:process.arch,packaged:!!executablePath,checks,elapsed_ms:Date.now()-started};
    fs.writeFileSync(path.join(report,'electron-smoke.json'),JSON.stringify(result,null,2)+'\n');
    console.log(JSON.stringify(result));
  }finally{
    lines.close();
    if(app)await app.close().catch(()=>{});
    fixture.stdin.end();
    const force=setTimeout(()=>fixture.kill(),5000);
    try{await fixtureExit;}finally{clearTimeout(force);}
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:300});
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
