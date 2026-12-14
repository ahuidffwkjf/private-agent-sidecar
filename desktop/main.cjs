const {app,BrowserWindow,Menu,dialog,ipcMain,session,shell}=require('electron');
const {spawn,execFile}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const readline=require('node:readline');
const {ECS_ACCESS_LIMIT,parseEcsAccess,parseHarnessEnrollment,validateConnection,trustedNavigation,trustedLocalFileNavigation,backendCommand,validateReady}=require('./policy.cjs');
const {writePrivateJson}=require('./persistence.cjs');

app.setName('Sidecar Toy');
app.setPath('userData',path.join(app.getPath('appData'),'Sidecar Toy'));
if(process.env.SIDECAR_SMOKE_DATA_DIR){
  if(!path.isAbsolute(process.env.SIDECAR_SMOKE_DATA_DIR))throw new Error('Smoke data directory must be absolute');
  app.setPath('userData',process.env.SIDECAR_SMOKE_DATA_DIR);
}
const root=path.resolve(__dirname,'..');
let window,settingsWindow,backend,config={mode:'ecs'},origin='',quitting=false,backendReady=false;
let localUsers=[],selectedUser='Alice';
const settingsFile=()=>path.join(app.getPath('userData'),'connection.json');
const accessFile=()=>path.join(app.getPath('userData'),'ecs-access.private.json');
const ecsWorkspace=()=>path.join(app.getPath('userData'),'ecs-workspace');
const applicationFile=()=>path.join(app.getPath('userData'),'ecs-application.json');
const applicationBootstrap=()=>JSON.parse(fs.readFileSync(
  process.env.SIDECAR_SMOKE_DATA_DIR&&process.env.SIDECAR_SMOKE_BOOTSTRAP||path.join(__dirname,'assets','ecs-bootstrap.json'),'utf8'));
const settingsURL=require('node:url').pathToFileURL(path.join(__dirname,'settings.html')).href;

let enrollmentPending;
let loginPending=false;
function finishEcsLogin(bundle){
  const {access}=parseEcsAccess(Buffer.from(JSON.stringify(bundle)));
  if(access.schema!=='sidecar-ecs-access/2')throw new Error('Relay 未返回绑定 Harness 的接入配置。');
  if(config.mode!=='ecs')writePrivateJson(settingsFile(),{mode:'ecs'});
  writePrivateJson(accessFile(),access);
  try{fs.rmSync(applicationFile(),{force:true});}catch{}
  app.relaunch();app.quit();
  return {ok:true};
}
function backendJson(input){
  const command=backendCommand({packaged:app.isPackaged,resources:process.resourcesPath,root});
  return new Promise((resolve,reject)=>{
    const child=execFile(command.file,command.args,{cwd:app.isPackaged?process.resourcesPath:root,
      windowsHide:true,timeout:25000,maxBuffer:65536},(error,stdout)=>{
      if(error){reject(new Error('本机后端未能完成操作'));return;}
      try{resolve(JSON.parse(stdout));}
      catch{reject(new Error('本机后端响应无效'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({...input,data_dir:ecsWorkspace()})+'\n');
  });
}
function localHarnessEnrollment(){
  if(enrollmentPending)return enrollmentPending;
  enrollmentPending=backendJson({mode:'ecs-enrollment'}).then(parseHarnessEnrollment)
    .finally(()=>{enrollmentPending=null;});
  return enrollmentPending;
}

function connectionSettings(){
  if(settingsWindow&&!settingsWindow.isDestroyed()){settingsWindow.focus();return;}
  settingsWindow=new BrowserWindow({width:580,height:650,minWidth:480,minHeight:560,parent:window,
    title:'Sidecar 登录',autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
  settingsWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  settingsWindow.webContents.on('will-navigate',(event,url)=>{if(!trustedLocalFileNavigation(url,settingsURL))event.preventDefault();});
  settingsWindow.loadFile(path.join(__dirname,'settings.html'));
  settingsWindow.on('closed',()=>{settingsWindow=null;});
}
function settingsSender(event){
  if(!settingsWindow||event.sender!==settingsWindow.webContents||event.senderFrame!==settingsWindow.webContents.mainFrame||!trustedLocalFileNavigation(event.senderFrame.url,settingsURL))throw new Error('Settings IPC is restricted to the settings window');
}
function createMenu(){
  const mac=process.platform==='darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac?[{label:'Sidecar Toy',submenu:[{role:'about'},{type:'separator'},{label:'连接设置…',accelerator:'CmdOrCtrl+,',click:connectionSettings},{type:'separator'},{role:'hide'},{role:'hideOthers'},{role:'unhide'},{type:'separator'},{role:'quit'}]}]:[]),
    {label:'文件',submenu:[{label:'连接设置…',accelerator:mac?undefined:'Ctrl+,',click:connectionSettings},{label:'打开数据目录',click:()=>shell.openPath(app.getPath('userData'))},{type:'separator'},mac?{role:'close'}:{role:'quit'}]},
    ...(localUsers.length?[{label:'演示用户',submenu:localUsers.map((user,index)=>({label:user.name,type:'radio',checked:user.name===selectedUser,accelerator:`CmdOrCtrl+${index+1}`,click:()=>switchUser(user)}))}]:[]),
    {label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'视图',submenu:[{label:'重新加载',accelerator:'CmdOrCtrl+R',click:()=>window?.reload()},{role:'resetZoom'},{role:'zoomIn'},{role:'zoomOut'},{role:'togglefullscreen'}]},
    {label:'窗口',submenu:[{role:'minimize'},{role:'zoom'},...(mac?[{role:'front'}]:[])]}
  ]));
}
async function switchUser(user){
  if(!window||!localUsers.some(u=>u.name===user.name&&u.url===user.url))return;
  selectedUser=user.name;origin=user.url;createMenu();
  window.setTitle('Sidecar Toy · '+selectedUser);
  try{await window.loadURL(origin+'/ui?desktop=1&toy=1');}
  catch{dialog.showErrorBox('用户切换失败','本地演示服务未响应，请退出应用后重新启动。');}
}
async function stopBackend(){
  const child=backend;backend=null;backendReady=false;
  if(!child||child.exitCode!==null)return;
  await new Promise(resolve=>{
    const timeout=setTimeout(()=>{child.kill('SIGKILL');resolve();},7000);
    child.once('exit',()=>{clearTimeout(timeout);resolve();});
    try{child.stdin.end('shutdown\n');}catch{child.kill();}
  });
}
async function startBackend(){
  if(config.mode==='ecs'&&!fs.existsSync(accessFile()))throw new Error('请先在连接设置中导入 ECS 接入文件。');
  const token=randomBytes(32).toString('hex');
  const command=backendCommand({packaged:app.isPackaged,resources:process.resourcesPath,root});
  if(!fs.existsSync(command.file))throw new Error('找不到本机后端。源码运行请先执行 npm run setup；发行版请重新安装完整安装包。');
  const logs=path.join(app.getPath('userData'),'logs');fs.mkdirSync(logs,{recursive:true,mode:0o700});
  const fd=fs.openSync(path.join(logs,'backend.log'),'w',0o600);
  const child=spawn(command.file,command.args,{cwd:app.isPackaged?process.resourcesPath:root,windowsHide:true,stdio:['pipe','pipe',fd],env:{...process.env,PYTHONUTF8:'1',PYTHONUNBUFFERED:'1',PYTHONDONTWRITEBYTECODE:'1'}});
  fs.closeSync(fd);backend=child;
  const ready=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('本机服务启动超时，请查看数据目录中的 logs/backend.log')),60000);
    const lines=readline.createInterface({input:child.stdout});
    const fail=()=>{clearTimeout(timeout);reject(new Error('本机服务已停止，请查看 logs/backend.log'));};
    child.once('error',error=>{clearTimeout(timeout);reject(error);});
    child.once('exit',fail);
    lines.once('line',line=>{
      clearTimeout(timeout);lines.close();
      try{
        if(line.length>4096)throw new Error('服务启动响应过长');
        const value=validateReady(JSON.parse(line));
        child.removeListener('exit',fail);resolve(value);
      }catch(error){reject(error);}
    });
    // Session token is private IPC data; never command-line arguments or query strings.
    child.stdin.on('error',()=>{});
    child.stdin.write(JSON.stringify({token,data_dir:config.mode==='ecs'?ecsWorkspace():path.join(app.getPath('userData'),'workspace'),mode:config.mode==='ecs'?'ecs':'toy',...(config.mode==='ecs'?{access_file:accessFile()}:{})})+'\n');
  });
  backendReady=true;
  child.once('exit',()=>{
    if(!quitting&&backendReady){backendReady=false;dialog.showMessageBox(window,{type:'error',message:'本机服务已停止',detail:'已有数据仍保存在本机。请退出并重新启动应用。'});}
  });
  return {...ready,token};
}
async function start(){
  try {if(fs.existsSync(settingsFile()))config=validateConnection(JSON.parse(fs.readFileSync(settingsFile(),'utf8')));}
  catch {config={mode:'ecs'};await dialog.showMessageBox({type:'warning',message:'连接设置无效，请重新配置 ECS 接入。'});}
  const isolated=session.fromPartition(`sidecar-${randomBytes(12).toString('hex')}`);
  if(config.mode!=='remote')await isolated.setProxy({mode:'direct'});
  isolated.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  isolated.setPermissionCheckHandler(()=>false);
  window=new BrowserWindow({width:1180,height:800,minWidth:920,minHeight:620,title:'Sidecar Toy',backgroundColor:'#f5f5f5',
    icon:path.join(__dirname,'assets/icon.png'),show:false,autoHideMenuBar:process.platform!=='darwin',
    webPreferences:{session:isolated,nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false}});
  createMenu();window.once('ready-to-show',()=>window.show());
  window.on('closed',()=>{window=null;});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('page-title-updated',event=>{event.preventDefault();window?.setTitle('Sidecar Toy'+(localUsers.length?' · '+selectedUser:''));});
  for(const eventName of ['will-navigate','will-redirect'])window.webContents.on(eventName,(event,url)=>{if(!trustedNavigation(url,origin))event.preventDefault();});
  window.webContents.on('will-attach-webview',event=>event.preventDefault());
  await window.loadFile(path.join(__dirname,'assets/loading.html'));window.show();
  if(config.mode==='ecs'&&!fs.existsSync(accessFile())){connectionSettings();return;}
  try {
    if(config.mode!=='remote'){
      const result=await startBackend();origin=result.origin;
      localUsers=result.users;
      for(const url of localUsers.length?localUsers.map(u=>u.url):[origin])await isolated.cookies.set({url,name:'sidecar_desktop_session',value:result.token,httpOnly:true,sameSite:'strict',path:'/'});
      createMenu();
    }else origin=config.url;
    await window.loadURL(origin+(config.mode==='ecs'?'/ui?desktop=1&toy=1&online=1':localUsers.length?'/ui?desktop=1&toy=1':'/ui?desktop=1'));
    if(config.mode==='ecs'&&fs.existsSync(applicationFile()))connectionSettings();
  } catch(error){
    await stopBackend();
    if(quitting)return;
    const response=await dialog.showMessageBox(window,{type:'error',message:'无法启动 Sidecar',detail:error.message,buttons:['连接设置','退出']});
    if(response.response===0)connectionSettings();else app.quit();
  }
}
if(!app.requestSingleInstanceLock())app.quit();
else {
  app.on('second-instance',()=>{if(window){if(window.isMinimized())window.restore();window.show();window.focus();}});
  app.whenReady().then(()=>{
    ipcMain.handle('connection:read',event=>{settingsSender(event);return {...config,ecsConfigured:fs.existsSync(accessFile()),hasApplication:fs.existsSync(applicationFile())};});
    ipcMain.handle('connection:application',async(event,action)=>{
      settingsSender(event);
      if(!['apply','status'].includes(action)||loginPending||enrollmentPending)return {error:'另一项身份操作正在进行，请稍后重试。'};
      if(action==='status'&&!fs.existsSync(applicationFile()))return {status:'missing'};
      loginPending=true;
      try{
        if(action==='apply')writePrivateJson(applicationFile(),{requested:true});
        const response=await backendJson({mode:'ecs-application',action,bootstrap:applicationBootstrap()});
        if(response.access)return finishEcsLogin(response.access);
        if(response.status==='missing'){
          fs.rmSync(applicationFile(),{force:true});
          return {status:'missing'};
        }
        if(response.status==='pending'&&/^[a-f0-9]{32}$/.test(response.request_id)&&/^harness:[a-f0-9]{32}$/.test(response.harness_id)){
          return {status:'pending',requestId:response.request_id,harnessId:response.harness_id};
        }
        const messages={application_not_accepted:'Relay 未接受此身份的申请。',relay_upgrade_required:'公网 Relay 尚未启用一键申请。',
          try_later:'申请较多，请稍后重试。',different_experiment:'现有工作区属于另一个实验，未改变。',workspace_unavailable:'无法读取或写入本机工作区。'};
        return {error:messages[response.error]||'无法连接 Relay，请检查网络后重试。'};
      }catch{return {error:'无法完成申请或保存凭证，请检查本机数据目录后重试。'};}
      finally{loginPending=false;}
    });
    ipcMain.handle('connection:login',async(event,code)=>{
      settingsSender(event);
      if(loginPending||enrollmentPending)return {error:'另一项身份操作正在进行，请稍后重试。'};
      if(typeof code!=='string'||code.length>ECS_ACCESS_LIMIT||!/^sidecar-invite-v1\.[A-Za-z0-9_-]+$/.test(code))return {error:'邀请码格式无效。'};
      const messages={invalid_invitation:'邀请码格式无效。',invitation_not_accepted:'邀请码无效、已过期，或已绑定到另一个 Harness。',
        relay_upgrade_required:'Relay 尚未启用邀请码登录。',try_later:'请求过多，请稍后重试。',
        relay_unavailable:'无法通过 HTTPS 连接 Relay，请检查网络或联系管理员。',
        different_experiment:'此邀请码属于另一个实验，现有工作区未改变。',workspace_unavailable:'无法读取或写入本机工作区。'};
      loginPending=true;
      try{
        const response=await backendJson({mode:'ecs-login',code});
        if(response.error)return {error:messages[response.error]||'Relay 返回的接入配置无效。'};
        return finishEcsLogin(response.access);
      }catch{return {error:'无法完成登录。请检查本机数据目录后用同一个邀请码重试。'};}
      finally{loginPending=false;}
    });
    ipcMain.handle('connection:enrollment',async event=>{
      settingsSender(event);
      if(loginPending)return {error:'登录正在进行，请稍后重试。'};
      const selected=await dialog.showSaveDialog(settingsWindow,{defaultPath:'harness-enrollment.json',
        filters:[{name:'Harness 登记文件',extensions:['json']}]});
      if(selected.canceled||!selected.filePath)return {};
      if(loginPending)return {error:'登录正在进行，请稍后重试。'};
      const request=await localHarnessEnrollment();
      try{writePrivateJson(selected.filePath,request);}
      catch{return {error:'无法保存 Harness 登记文件，请选择可写入的目录。'};}
      return {harnessId:request.harness_id};
    });
    ipcMain.handle('connection:import',async event=>{
      settingsSender(event);
      const selected=await dialog.showOpenDialog(settingsWindow,{properties:['openFile'],filters:[{name:'ECS 接入文件',extensions:['json']}]});
      if(selected.canceled)return {configured:fs.existsSync(accessFile())};
      const filename=selected.filePaths[0];
      let bytes;
      try{
        if(fs.statSync(filename).size>ECS_ACCESS_LIMIT)return {error:'接入文件过大'};
        bytes=fs.readFileSync(filename);
      }catch{return {error:'无法读取接入文件，请确认文件仍可访问后重试'};}
      let access,fingerprint;
      try{({access,fingerprint}=parseEcsAccess(bytes));}
      catch(error){return {error:error.message};}
      if(access.harness_id){
        try{
          if((await localHarnessEnrollment()).harness_id!==access.harness_id)return {error:'此接入文件绑定的是另一个 Harness。请导出本机登记文件并联系管理员。'};
        }catch(error){return {error:error.message};}
      }
      const answer=await dialog.showMessageBox(settingsWindow,{type:'question',message:'信任此 ECS 接入配置？',detail:access.relay_url+'\nCA SHA-256: '+fingerprint+(access.harness_id?'\nHarness: '+access.harness_id:''),buttons:['取消','导入'],defaultId:0,cancelId:0});
      if(answer.response!==1)return {configured:fs.existsSync(accessFile())};
      try{writePrivateJson(accessFile(),access);}
      catch{return {error:'无法将 ECS 接入文件写入本机数据目录。请确认当前用户可写入该目录，再重试。'};}
      return {configured:true};
    });
    ipcMain.handle('connection:save',async(event,value)=>{
      settingsSender(event);const next=validateConnection(value);
      if(next.mode==='ecs'&&!fs.existsSync(accessFile()))throw new Error('请先导入管理员提供的 ECS 接入文件');
      if(next.mode==='remote'){
        const answer=await dialog.showMessageBox(settingsWindow,{type:'question',message:'连接到此 Sidecar 服务？',detail:next.url+'\n该服务将提供应用页面和数据，仅连接你信任的服务。',buttons:['取消','连接'],defaultId:0,cancelId:0});
        if(answer.response!==1)return {saved:false};
      }
      try{writePrivateJson(settingsFile(),next);}
      catch{throw new Error('无法保存连接设置。请确认当前用户可写入本机数据目录，再重试。');}
      app.relaunch();app.quit();return {saved:true};
    });
    return start();
  }).catch(error=>{dialog.showErrorBox('Sidecar 启动失败',error.message);app.quit();});
  app.on('activate',()=>{if(window){window.show();window.focus();}});
  app.on('window-all-closed',()=>app.quit());
  app.on('before-quit',event=>{if(!quitting){event.preventDefault();quitting=true;stopBackend().finally(()=>app.quit());}});
}
