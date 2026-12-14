const path=require('node:path');
const {fileURLToPath}=require('node:url');
const {X509Certificate}=require('node:crypto');
const ECS_ACCESS_LIMIT=32768;
const ECS_ACCESS_FIELDS=['schema','relay_url','relay_token','ca_pem','experiment_id'];
const HARNESS_ID=/^harness:[a-f0-9]{32}$/;
function parseHarnessEnrollment(value){
  const identity=value?.identity;
  if(value?.schema!=='sidecar-harness-enrollment/1'||!HARNESS_ID.test(value.harness_id)||
     identity?.agent_id!=='agent:'+value.harness_id.slice(8)||
     ![identity.signing_key,identity.encryption_key].every(key=>typeof key==='string'&&/^[A-Za-z0-9_-]{43}$/.test(key))||
     typeof identity.proof!=='string'||!(/^[A-Za-z0-9_-]{86}$/.test(identity.proof)))throw new Error('无法读取本机 Harness 公共身份');
  return {schema:value.schema,harness_id:value.harness_id,identity:{agent_id:identity.agent_id,
    signing_key:identity.signing_key,encryption_key:identity.encryption_key,proof:identity.proof}};
}
function parseEcsAccess(bytes){
  if(bytes.length>ECS_ACCESS_LIMIT)throw new Error('接入文件过大');
  let encoding='utf-8';
  if(bytes[0]===0xff&&bytes[1]===0xfe)encoding='utf-16le';
  if(bytes[0]===0xfe&&bytes[1]===0xff)encoding='utf-16be';
  let access;
  try{access=JSON.parse(new TextDecoder(encoding,{fatal:true}).decode(bytes));}
  catch{throw new Error('接入文件无法读取为 JSON，请选择管理员提供的原始接入文件');}
  if(!access||typeof access!=='object'||Array.isArray(access))throw new Error('接入文件必须是一个 JSON 对象');
  const fields=access.schema==='sidecar-ecs-access/2'?[...ECS_ACCESS_FIELDS,'harness_id']:ECS_ACCESS_FIELDS;
  const required=fields.filter(field=>!Object.hasOwn(access,field));
  if(required.length)throw new Error('接入文件缺少必填字段：'+required.join('、'));
  if(!['sidecar-ecs-access/1','sidecar-ecs-access/2'].includes(access.schema))throw new Error('接入文件版本不受支持，请向管理员索取 ECS 接入文件');
  if(access.schema==='sidecar-ecs-access/2'&&(typeof access.harness_id!=='string'||!HARNESS_ID.test(access.harness_id)||
     typeof access.relay_token!=='string'||!(/^[A-Za-z0-9_-]{64}$/.test(access.relay_token))))throw new Error('接入文件的 Harness 身份或凭证格式无效');
  let relayURL;
  if(typeof access.relay_url==='string'){
    try{relayURL=new URL(access.relay_url);}catch{}
  }
  if(!relayURL||relayURL.protocol!=='https:'||relayURL.username||relayURL.password||relayURL.search||relayURL.hash||relayURL.pathname!=='/'||!relayURL.port)throw new Error('接入文件必须使用带端口的 HTTPS 服务地址');
  if(typeof access.relay_token!=='string'||access.relay_token.length<32||access.relay_token.length>4096)throw new Error('接入文件的 Relay 令牌格式无效');
  if(typeof access.experiment_id!=='string'||!access.experiment_id||access.experiment_id.length>100)throw new Error('接入文件的实验编号格式无效');
  let certificate;
  try{certificate=new X509Certificate(access.ca_pem);}
  catch{throw new Error('接入文件的 CA 证书格式无效');}
  if(!certificate.ca||Date.parse(certificate.validTo)<=Date.now())throw new Error('接入证书无效或已过期');
  // Persist only the versioned fields consumed by the backend.
  return {access:Object.fromEntries(fields.map(field=>[field,access[field]])),fingerprint:certificate.fingerprint256};
}
function validateConnection(value){
  if(value?.mode==='ecs')return {mode:'ecs'};
  if(value?.mode==='local')return {mode:'local'};
  if(value?.mode!=='remote'||typeof value.url!=='string')throw new Error('请选择本机工作区或现有 Sidecar 服务');
  let url;try{url=new URL(value.url);}catch{throw new Error('请输入完整的 Sidecar 地址');}
  if(url.username||url.password||url.search||url.hash)throw new Error('地址不能包含密码、查询参数或片段');
  const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(url.protocol!=='https:'&&!(url.protocol==='http:'&&loopback))throw new Error('远程服务必须使用 HTTPS；HTTP 仅允许本机回环地址');
  if(url.pathname!=='/'&&url.pathname!=='/ui')throw new Error('请输入服务根地址，不含路径前缀');
  return {mode:'remote',url:url.origin};
}
function trustedNavigation(candidate,base){
  try{const a=new URL(candidate),b=new URL(base);return a.origin===b.origin&&['http:','https:'].includes(a.protocol)&&!a.username&&!a.password;}catch{return false;}
}
function trustedLocalFileNavigation(candidate,expected){
  try{
    const actual=new URL(candidate),target=new URL(expected);
    if(actual.protocol!=='file:'||target.protocol!=='file:'||actual.host||target.host||actual.search||actual.hash)return false;
    // Node and Chromium encode unreserved characters such as '~' differently.
    return fileURLToPath(actual)===fileURLToPath(target);
  }catch{return false;}
}
function backendCommand({packaged,resources,root,platform=process.platform}){
  if(packaged)return {file:path.join(resources,'backend',platform==='win32'?'SidecarBackend.exe':'SidecarBackend'),args:[]};
  return {file:path.join(root,'desktop','.venv',platform==='win32'?'Scripts/python.exe':'bin/python'),args:['-m','agent_sidecar.desktop']};
}
function validateReady(value){
  function localOrigin(raw){
    const url=new URL(raw);
    if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||!url.port)throw new Error('服务启动地址无效');
    return url.origin;
  }
  const origin=localOrigin(value.url);
  const users=value.users||[];
  if(!Array.isArray(users)||users.length>4)throw new Error('演示用户列表无效');
  const names=new Set(),origins=new Set();
  const parsed=users.map(user=>{
    if(!['Alice','Bob','Carol','Dave'].includes(user.name)||names.has(user.name))throw new Error('演示用户身份无效');
    const url=localOrigin(user.url);names.add(user.name);
    if(origins.has(url))throw new Error('演示用户地址重复');
    origins.add(url);return {name:user.name,url};
  });
  if(parsed.length&&(!origins.has(origin)||parsed.length!==4))throw new Error('演示用户列表不完整');
  return {origin,users:parsed};
}
module.exports={ECS_ACCESS_LIMIT,parseEcsAccess,parseHarnessEnrollment,validateConnection,trustedNavigation,trustedLocalFileNavigation,backendCommand,validateReady};
