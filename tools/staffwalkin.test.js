// Restart → straight back in, for EVERY colleague (not only the owner):
// a person's own approved device continues their session from anywhere (cloud/remote),
// while a different or never-seen device still signs in with email + password.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert'),{spawn}=require('child_process'),crypto=require('crypto');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'walk-'));
fs.writeFileSync(path.join(D,'data.json'),JSON.stringify({n:200,virgin:true,empSeq:0,staff:[],tickets:[],calls:[],cands:[],ints:[],leaves:[],visitors:[],rooms:[],svc:[],msgs:[],notifs:[],log:[],grants:{},relogins:[],disabled:{}}));
const PORT=21000+Math.floor(Math.random()*900);
const boot=()=>spawn(process.execPath,[path.join(__dirname,'..','server','server.js')],{env:Object.assign({},process.env,{HUB_DATA_DIR:D,PORT:String(PORT),HUB_CLOUD:'1'}),stdio:['ignore','pipe','pipe']});
let srv=boot();
const waitFor=async p=>{for(let i=0;i<80;i++){try{await fetch('http://127.0.0.1:'+PORT+p);return}catch(e){await new Promise(r=>setTimeout(r,100))}}throw new Error('server did not start')};
const dk=()=>crypto.randomBytes(16).toString('hex');
let OK;
async function call(p,body,dev,pass){const h={'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dev||''};if(pass!==undefined)h['X-Staff-Pass']=pass;const r=await fetch('http://127.0.0.1:'+PORT+p,{method:body===undefined?'GET':'POST',headers:h,body:body===undefined?undefined:JSON.stringify(body)});let j=null;try{j=await r.json()}catch(e){}return{s:r.status,j}}
(async()=>{
  for(let i=0;i<60&&!fs.existsSync(path.join(D,'office-passcode.txt'));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,400));
  OK=fs.readFileSync(path.join(D,'office-passcode.txt'),'utf8').trim();
  // this test runs in cloud mode: every request arrives "remotely" (isLocal is false)
  // the Hub needs its built-in owner first (resume looks for them)
  const dIt=dk();
  const owner=(await call('/api/register',{name:'M_Issed',role:'it',dev:dIt,fresh:true})).j;
  assert.ok(owner&&owner.builtin,'built-in owner stamped');
  const dA=dk();
  const m=(await call('/api/register',{name:'Colleague',role:'hr',dev:dA,fresh:true})).j;
  assert.ok(m.id,'member joined from their own device');
  // remote walk-in on their own device: straight back in, no password
  let r=await call('/api/staff/owner-resume',{},dA);
  assert.equal(r.s,200,'own device walks in remotely '+JSON.stringify(r.j));
  assert.equal(r.j.id,m.id,'as themselves');
  // Admin gives them an email — the standard staff setup (and it sets forceLogin)
  const dAd=dk();
  assert.equal((await call('/api/register',{name:'Boss',role:'admin',dev:dAd,fresh:true})).s,200,'admin registered');
  const up=await call('/api/staff/update',{id:m.id,email:'col@elitejobs.rw'},dAd,OK);
  assert.equal(up.s,200,'email set '+JSON.stringify(up.j));
  // restart on the SAME device after the email: register continues the session — never MIGRATED
  const again=await call('/api/register',{name:'Colleague',role:'hr',dev:dA,fresh:true});
  assert.equal(again.s,200,'own device continues after the email '+JSON.stringify(again.j));
  assert.equal(again.j.id,m.id,'same member');
  // the remote walk-in still works with an email (and forceLogin) on file
  r=await call('/api/staff/owner-resume',{},dA);
  assert.equal(r.s,200,'own device walks in with an email on file');
  assert.equal(r.j.id,m.id);
  // a DIFFERENT device must sign in with email + password
  const other=await call('/api/register',{name:'Colleague',role:'hr',dev:dk(),fresh:true});
  assert.equal(other.s,400,'a different device is refused');
  assert.match(String((other.j&&other.j.error)||''),/email and password/);
  // and a device that was never theirs does not walk in
  const r2=await call('/api/staff/owner-resume',{},dk());
  assert.equal(r2.s,403,'a stranger device does not walk in');
  srv.kill();
  console.log('staffwalkin PASS');
})().catch(e=>{console.error('staffwalkin FAIL',e);srv.kill();process.exit(1)});
