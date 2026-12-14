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
  const launch=(directory=temp)=>_electron.launch({...(executablePath?{executablePath}:{args:[path.join(root,'desktop')]}),
    env:{...env,SIDECAR_SMOKE_DATA_DIR:directory},timeout:30000});
  async function waitSettings(application){
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      const page=application.windows().find(p=>p.url().endsWith('/settings.html'));
      if(page)return page;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('login window did not open');
  }
  async function verifyWorkspace(application,directory){
    const access=JSON.parse(fs.readFileSync(path.join(directory,'ecs-access.private.json'),'utf8'));
    assert(access.schema==='sidecar-ecs-access/2'&&access.harness_id.startsWith('harness:'));
    const workspace=await application.firstWindow();
    await workspace.waitForURL('**/ui?desktop=1&toy=1&online=1',{timeout:30000});
    const identity=await workspace.evaluate(async()=>{
      const result=await fetch('/v1/identity');
      if(!result.ok)throw Error('Failed to read local identity');
      return (await result.json()).agent_id;
    });
    assert('harness:'+identity.slice(6)===access.harness_id);
    await workspace.getByRole('button',{name:'确认并进入实验',exact:true}).waitFor();
  }
  let app;
  try{
    const [line]=await Promise.race([once(lines,'line'),fixtureExit.then(()=>{throw Error('TLS fixture exited');})]);
    const ready=JSON.parse(line);
    assert(ready.synthetic===true);
    env.SIDECAR_SMOKE_BOOTSTRAP=ready.bootstrap_file;
    app=await launch();
    let page=await waitSettings(app);
    await page.getByRole('button',{name:'一键申请',exact:true}).waitFor();
    fs.mkdirSync(report,{recursive:true});
    await page.screenshot({path:path.join(report,'login.png')});
    await page.locator('#invitation-login summary').click();
    const submit=page.getByRole('button',{name:'登录',exact:true});
    const code=page.getByLabel('管理员邀请码');
    await submit.waitFor();
    const hiddenSettings=page.locator('#advanced-settings');
    assert(!(await hiddenSettings.evaluate(el=>el.open)));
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
    app=await launch();
    await verifyWorkspace(app,temp);
    await app.close();
    const applicant=path.join(temp,'applicant');
    app=await launch(applicant);
    page=await waitSettings(app);
    await page.getByRole('button',{name:'一键申请',exact:true}).click();
    const pending=page.locator('#application-status').filter({hasText:'待审批'});
    await pending.waitFor();
    const request=(await pending.textContent()).match(/[a-f0-9]{32}$/)?.[0];
    assert(request&&!fs.existsSync(path.join(applicant,'ecs-access.private.json')));
    await app.close();
    app=await launch(applicant);
    page=await waitSettings(app);
    await page.locator('#application-status').filter({hasText:request}).waitFor();
    await app.evaluate(({app})=>{app.relaunch=()=>{};});
    const received=once(lines,'line');
    const applicationClosed=app.waitForEvent('close',{timeout:28000});
    fixture.stdin.write(JSON.stringify({approve:request})+'\n');
    assert(JSON.parse((await received)[0]).status==='approved');
    await applicationClosed;
    app=await launch(applicant);
    await verifyWorkspace(app,applicant);
    const checks=['login appears on first launch','invalid invitation stays on login','one action stores bound access and exits',
      'reopen reaches ECS workspace with same identity','experiment consent still required',
      'one-click application remains pending after restart','approval automatically opens the bound ECS workspace'];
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
