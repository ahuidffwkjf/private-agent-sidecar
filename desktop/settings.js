'use strict';
const form=document.querySelector('#settings'),url=document.querySelector('#url'),error=document.querySelector('#error'),save=document.querySelector('#save');
const fields=document.querySelector('#connection-fields');
function toggle(){url.disabled=form.elements.mode.value!=='remote';url.required=!url.disabled;}
form.addEventListener('change',toggle);
const accessStatus=document.querySelector('#access-status'),importAccess=document.querySelector('#import-access');
const loginForm=document.querySelector('#login'),invite=document.querySelector('#invite-code'),loginButton=document.querySelector('#login-submit');
const loginStatus=document.querySelector('#login-status'),loginError=document.querySelector('#login-error');
if(loginForm)loginForm.addEventListener('submit',async event=>{
  event.preventDefault();
  if(loginButton.disabled)return;
  const code=invite.value.trim();
  invite.disabled=loginButton.disabled=fields.disabled=true;
  loginStatus.textContent='正在验证邀请码…';
  loginError.textContent='';
  try{
    const result=await window.connectionSettings.login(code);
    if(!result.ok){loginError.textContent=result.error||'无法登录。';return;}
    invite.value='';
    loginStatus.textContent='登录成功，正在打开 Sidecar…';
  }catch{loginError.textContent='无法登录，请重试。';}
  finally{
    if(loginError.textContent){loginStatus.textContent='';invite.disabled=loginButton.disabled=fields.disabled=false;}
  }
});
const exportEnrollment=document.querySelector('#export-enrollment');
if(exportEnrollment)exportEnrollment.addEventListener('click',async()=>{
  exportEnrollment.disabled=true;
  error.textContent='';
  try{
    const result=await window.connectionSettings.exportEnrollment();
    if(result.error)error.textContent=result.error;
    else if(result.harnessId)document.querySelector('#enrollment-status').textContent='已导出：'+result.harnessId;
  }catch(e){error.textContent=e.message;}
  finally{exportEnrollment.disabled=false;}
});
window.connectionSettings.read().then(value=>{form.elements.mode.value=value.mode;url.value=value.url||'';if(accessStatus)accessStatus.textContent=value.ecsConfigured?'已导入接入授权':'未导入接入授权';toggle();fields.disabled=false;if(loginForm){invite.disabled=loginButton.disabled=false;if(!value.ecsConfigured)invite.focus();}}).catch(e=>{error.textContent=e.message;if(loginError)loginError.textContent='无法读取本机设置。';});
if(importAccess)importAccess.addEventListener('click',async()=>{
  importAccess.disabled=true;
  error.textContent='';
  try{
    const result=await window.connectionSettings.importAccess();
    if(result.error){error.textContent=result.error;return;}
    accessStatus.textContent=result.configured?'已导入接入授权':'未导入接入授权';
  }catch(e){error.textContent=e.message;}
  finally{importAccess.disabled=false;}
});
form.addEventListener('submit',async event=>{event.preventDefault();save.disabled=true;error.textContent='';try{await window.connectionSettings.save({mode:form.elements.mode.value,url:url.value.trim()});}catch(e){error.textContent=e.message;}finally{save.disabled=false;}});
