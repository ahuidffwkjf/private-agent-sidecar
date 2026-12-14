const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateConnection,trustedNavigation,trustedLocalFileNavigation,backendCommand,validateReady}=require('../policy.cjs');
test('settings file URL permits equivalent tilde encoding but no other file or origin',()=>{
  const path=require('node:path');
  const {pathToFileURL}=require('node:url');
  const expected=pathToFileURL(path.resolve('RUNNER~1/resources/app.asar/settings.html')).href;
  assert(trustedLocalFileNavigation(expected,expected));
  assert(trustedLocalFileNavigation(expected.replace(/%7e/ig,'~'),expected));
  for(const url of [expected+'?x=1',expected+'#x',expected.replace('settings.html','preload.cjs'),expected.replace('file:','https:'),'file://other/settings.html','javascript:alert(1)',expected.replace('settings.html','%2fsettings.html')])assert(!trustedLocalFileNavigation(url,expected));
});
test('remote connections require TLS except exact loopback hosts',()=>{
  assert.deepEqual(validateConnection({mode:'ecs'}),{mode:'ecs'});
  assert.deepEqual(validateConnection({mode:'local'}),{mode:'local'});
  assert.equal(validateConnection({mode:'remote',url:'https://example.com/ui'}).url,'https://example.com');
  assert.equal(validateConnection({mode:'remote',url:'http://127.0.0.1:8801'}).url,'http://127.0.0.1:8801');
  for(const url of ['http://example.com','http://127.0.0.1.evil.com','file:///etc/passwd','javascript:alert(1)','https://user:pass@example.com','https://example.com/?key=secret','https://example.com/#secret','https://example.com/prefix'])assert.throws(()=>validateConnection({mode:'remote',url}));
});
test('navigation cannot escape the chosen backend origin',()=>{
  assert(trustedNavigation('https://example.com/ui/admin','https://example.com'));
  for(const url of ['file:///etc/passwd','https://other.com','https://example.com.evil.com','https://user:pass@example.com','http://example.com'])assert(!trustedNavigation(url,'https://example.com'));
});
test('platform specific backend commands are argument arrays, never shell strings',()=>{
  for(const platform of ['darwin','linux','win32']){
    const installed=backendCommand({packaged:true,resources:'/resources',root:'/source',platform});
    assert(installed.file.endsWith(platform==='win32'?'SidecarBackend.exe':'SidecarBackend'));
    assert.deepEqual(installed.args,[]);
    const dev=backendCommand({packaged:false,resources:'/resources',root:'/source',platform});
    assert.deepEqual(dev.args,['-m','agent_sidecar.desktop']);
    assert(dev.file.endsWith(platform==='win32'?'python.exe':'python'));
  }
});
test('toy readiness only accepts four unique loopback users',()=>{
  const users=['Alice','Bob','Carol','Dave'].map((name,i)=>({name,url:`http://127.0.0.1:${9000+i}`}));
  assert.equal(validateReady({url:users[0].url,users}).users.length,4);
  assert.throws(()=>validateReady({url:users[0].url,users:users.slice(0,2)}));
  assert.throws(()=>validateReady({url:users[0].url,users:[users[0],users[0],users[2],users[3]]}));
  assert.throws(()=>validateReady({url:'https://other.example',users}));
  assert.throws(()=>validateReady({url:users[0].url,users:[...users.slice(0,3),{name:'Dave',url:'http://remote.example:9004'}]}));
});

test('ECS import accepts Windows text encodings and keeps only backend fields',()=>{
  const {parseEcsAccess,parseHarnessEnrollment}=require('../policy.cjs');
  const {rootCertificates}=require('node:tls');
  const {X509Certificate}=require('node:crypto');
  const ca=rootCertificates.find(pem=>{
    const cert=new X509Certificate(pem);
    return cert.ca&&Date.parse(cert.validTo)>Date.now();
  });
  assert.ok(ca);
  const access={schema:'sidecar-ecs-access/1',relay_url:'https://example.com:8787',relay_token:'x'.repeat(32),ca_pem:ca,experiment_id:'试用'};
  const json=JSON.stringify({...access,label:'Windows export'});
  for(const bytes of [Buffer.from(json),Buffer.from('\ufeff'+json),Buffer.from('\ufeff'+json,'utf16le'),Buffer.from('\ufeff'+json,'utf16le').swap16()]){
    assert.deepEqual(parseEcsAccess(bytes),{access,fingerprint:new X509Certificate(ca).fingerprint256});
  }
  const parse=value=>parseEcsAccess(Buffer.from(JSON.stringify(value)));
  assert.throws(()=>parse(null),/JSON 对象/);
  assert.throws(()=>parse({schema:access.schema}),/缺少必填字段/);
  assert.throws(()=>parse({...access,schema:'sidecar-ecs-access/3'}),/版本不受支持/);
  const keyId='a'.repeat(32);
  const bound={...access,schema:'sidecar-ecs-access/2',harness_id:'harness:'+keyId,relay_token:'x'.repeat(64)};
  assert.deepEqual(parse(bound).access,bound);
  assert.throws(()=>parse({...bound,harness_id:undefined}),/harness_id/);
  assert.throws(()=>parse({...bound,harness_id:'another'}),/Harness 身份/);
  const registration={schema:'sidecar-harness-enrollment/1',harness_id:bound.harness_id,
    identity:{agent_id:'agent:'+keyId,signing_key:'a'.repeat(43),encryption_key:'b'.repeat(43),proof:'c'.repeat(86)}};
  assert.deepEqual(parseHarnessEnrollment({...registration, private_key:'SECRET_MARKER'}),registration);
  assert.throws(()=>parseHarnessEnrollment({...registration,harness_id:'harness:'+'b'.repeat(32)}),/公共身份/);
  assert.throws(()=>parse({...access,relay_url:'http://example.com:8787'}),/HTTPS/);
  assert.throws(()=>parse({...access,relay_token:''}),/令牌格式无效/);
  assert.throws(()=>parse({...access,ca_pem:'SECRET_MARKER'}),error=>error.message.includes('CA 证书格式无效')&&!error.message.includes('SECRET_MARKER'));
  assert.throws(()=>parseEcsAccess(Buffer.from('{')),/无法读取为 JSON/);
  assert.throws(()=>parseEcsAccess(Buffer.alloc(32769)),/接入文件过大/);
});
