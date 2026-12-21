// Staff page: Admin adds a member (password shown once, strong hash stored), the member signs in
// with email + password while the password is active, max two devices stay bound, suspend/relife/
// grants/delete behave, and the built-in member is untouchable by Admin.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert'),{spawn}=require('child_process'),crypto=require('crypto');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'sp-'));
fs.writeFileSync(path.join(D,'data.json'),JSON.stringify({n:200,virgin:true,empSeq:0,staff:[],tickets:[],calls:[],cands:[],ints:[],leaves:[],visitors:[],rooms:[],svc:[],msgs:[],notifs:[],log:[],grants:{},relogins:[],disabled:{}}));
const PORT=19000+Math.floor(Math.random()*900);
const boot=()=>spawn(process.execPath,[path.join(__dirname,'..','server','server.js')],{env:Object.assign({},process.env,{HUB_DATA_DIR:D,PORT:String(PORT)}),stdio:['ignore','pipe','pipe']});
let srv=boot();
const waitFor=async p=>{for(let i=0;i<80;i++){try{await fetch('http://127.0.0.1:'+PORT+p);return}catch(e){await new Promise(r=>setTimeout(r,100))}}throw new Error('server did not start')};
const dk=()=>crypto.randomBytes(16).toString('hex');
let OK;
async function call(p,body,dev,pass){const h={'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dev||''};if(pass!==undefined)h['X-Staff-Pass']=pass;const r=await fetch('http://127.0.0.1:'+PORT+p,{method:body===undefined?'GET':'POST',headers:h,body:body===undefined?undefined:JSON.stringify(body)});let j=null;try{j=await r.json()}catch(e){}return{s:r.status,j}}
const read=()=>JSON.parse(fs.readFileSync(path.join(D,'data.json'),'utf8'));
(async()=>{
  for(let i=0;i<60&&!fs.existsSync(path.join(D,'office-passcode.txt'));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,400));
  OK=fs.readFileSync(path.join(D,'office-passcode.txt'),'utf8').trim();
  const dAd=dk(),dNew=dk(),dNew2=dk(),dNew3=dk();
  const ad=(await call('/api/register',{name:'Boss Man',role:'admin',dev:dAd,fresh:true})).j;assert.ok(ad.id,'admin registered');
  // the built-in member stamps itself (the first real, non-@ IT holder)
  const dIt=dk();
  const itRec=(await call('/api/register',{name:'M_Issed',role:'it',dev:dIt,fresh:true})).j;assert.ok(itRec.id);
  assert.equal(read().staff.find(x=>x.id===itRec.id).builtin,true,'built-in IT stamped');
  assert.equal(read().staff.find(x=>x.id===itRec.id).dept,'IT Support');
  // the built-in member updates THEMSELF (first email issues the password); Admin still can’t touch them
  const self=await call('/api/staff/update',{id:itRec.id,email:'dev@elitejobs.rw'},dIt);
  assert.equal(self.s,200,'builtin self-update '+JSON.stringify(self.j));
  assert.ok(self.j.password&&self.j.password.length>=12,'first email set issues a password once');
  assert.equal((await call('/api/staff/update',{id:itRec.id,name:'Nope'},dAd,OK)).s,403,'admin still can’t touch builtin');
  // the OWNER has an email now (the field-report case): their device still walks straight in —
  // no 'This account signs in with email and password now', no forced flag left behind
  const rr=await call('/api/register',{name:itRec.name,role:'it',dev:dIt,fresh:true});
  assert.equal(rr.s,200,'the owner with an email still signs in on their device '+JSON.stringify(rr.j));
  assert.equal(rr.j.id,itRec.id,'same owner, back in');
  assert.ok(!read().staff.find(x=>x.id===itRec.id).forceLogin,'the owner is never held at the password gate');
  // owner locked out after an update: reissue the password from the Hub computer itself (loopback only)
  const rec1=await call('/api/staff/owner-recover',{},dIt);
  assert.equal(rec1.s,200,'owner recover '+JSON.stringify(rec1.j));
  assert.ok(rec1.j.password&&rec1.j.password.length>=12,'recover issues a fresh password');
  assert.equal((await call('/api/auth/login',{email:'dev@elitejobs.rw',pass:rec1.j.password,dev:dk()})).s,200,'the recovered password signs in');
  assert.equal((await call('/api/auth/login',{email:'dev@elitejobs.rw',pass:self.j.password,dev:dk()})).s,401,'the old password stopped working');
  // a second IT (with @) is IT Assistant, never built-in
  const it2=(await call('/api/register',{name:'@helper',role:'it',dev:dk(),fresh:true})).j;assert.ok(it2.id);
  assert.equal(read().staff.find(x=>x.id===it2.id).dept,'IT Assistant');
  assert.ok(!read().staff.find(x=>x.id===it2.id).builtin);
  // no office passcode stands in the way any more — the signed-in device is enough
  assert.equal((await call('/api/staff/list',undefined,dAd)).s,200);
  const list0=(await call('/api/staff/list',undefined,dAd)).j;assert.ok(Array.isArray(list0)&&list0.length===3);
  // Admin adds a member: password shown once, hash stored, active for 24 hours
  const add=(await call('/api/staff/add',{name:'Christine',role:'int',email:'chris@elitejobs.rw',gen:'female'},dAd,OK));
  assert.equal(add.s,200,'add '+JSON.stringify(add.j));
  assert.ok(add.j.password&&add.j.password.length>=12,'password generated');
  const rec=read().staff.find(x=>x.id===add.j.id);
  assert.ok(rec.pw&&rec.pw.h&&rec.pw.h.length===64&&rec.pw.h!==add.j.password,'only a strong hash is stored');
  assert.ok(rec.pwAct>Date.now(),'password active for the first day');
  assert.equal(rec.email,'chris@elitejobs.rw');
  // duplicate email refused
  assert.equal((await call('/api/staff/add',{name:'Other',role:'hr',email:'chris@elitejobs.rw'},dAd,OK)).s,400);
  // the member signs in with email + password on device 1, then device 2 — device 3 is refused
  const l1=await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dNew});
  assert.equal(l1.s,200,'login '+JSON.stringify(l1.j));assert.equal(l1.j.id,add.j.id);
  assert.equal((await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:'wrong-password',dev:dk()})).s,401);
  const l2=await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dNew2});
  assert.equal(l2.s,200,'second device');
  const l3=await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dNew3});
  assert.equal(l3.s,409,'two devices max');
  // restart on their OWN device keeps the session — no password, no login form; another device must sign in
  const own=await call('/api/register',{name:'Christine',role:'int',dev:dNew,fresh:true});
  assert.equal(own.s,200,'own device continues the session '+JSON.stringify(own.j));
  assert.equal(own.j.id,add.j.id,'same member');
  const foreign=await call('/api/register',{name:'Christine',role:'int',dev:dk(),fresh:true});
  assert.equal(foreign.s,400,'a different device is refused');
  assert.match(String((foreign.j&&foreign.j.error)||''),/email and password/);
  // the member sees their two devices on the list
  const list1=(await call('/api/staff/list',undefined,dAd,OK)).j;
  const cm=list1.find(x=>x.id===add.j.id);assert.equal(cm.devices.length,2);assert.ok(cm.pw.active);
  // relife after the password sleeps: age it on disk behind a restart, then relife it
  srv.kill();await new Promise(r=>srv.on('exit',r));
  const st=read();st.staff.find(x=>x.id===add.j.id).pwAct=Date.now()-1000;
  fs.writeFileSync(path.join(D,'data.json'),JSON.stringify(st));
  srv=boot();await waitFor('/api/pin/state');
  assert.equal((await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dk()})).s,403,'dormant password refuses sign-in');
  assert.equal((await call('/api/staff/relife',{id:add.j.id},dAd,OK)).s,200);
  assert.ok(read().staff.find(x=>x.id===add.j.id).pwAct>Date.now(),'relife activates 24 hours');
  assert.equal((await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dNew})).s,200,'signs in again on their own device after relife');
  // suspend: sign-in refused, and a relogin kick is queued for that person only
  assert.equal((await call('/api/staff/suspend',{id:add.j.id,on:false},dAd,OK)).s,200);
  assert.equal((await call('/api/auth/login',{email:'chris@elitejobs.rw',pass:add.j.password,dev:dk()})).s,403,'suspended refuses sign-in');
  assert.deepEqual(read().relogins.map(r=>r.uid).sort(),[add.j.id],'kick queued for the suspended member only — the owner is never asked to sign in again');
  assert.equal((await call('/api/staff/suspend',{id:add.j.id,on:true},dAd,OK)).s,200);
  // grants: Admin grants rooms; grants refuse builtin targets and unknown rooms
  assert.equal((await call('/api/grants/set',{uid:add.j.id,room:'reports',on:true},dAd,OK)).s,200);
  assert.ok(read().grants[add.j.id].includes('reports'));
  assert.equal((await call('/api/grants/set',{uid:add.j.id,room:'rehub',on:true},dAd,OK)).s,400);
  assert.equal((await call('/api/grants/set',{uid:add.j.id,room:'staffpage',on:true},dAd,OK)).s,400,'Staff page can’t be granted — Admin and IT Support only');
  assert.equal((await call('/api/grants/set',{uid:itRec.id,room:'reports',on:true},dAd,OK)).s,403,'builtin can’t be granted');
  // the built-in member is untouchable by Admin — and only they can use the lock button
  assert.equal((await call('/api/staff/update',{id:itRec.id,name:'Hacked'},dAd,OK)).s,403);
  assert.equal((await call('/api/staff/suspend',{id:itRec.id,on:false},dAd,OK)).s,403);
  assert.equal((await call('/api/staff/delete',{id:itRec.id},dAd,OK)).s,403);
  assert.equal((await call('/api/staff/lock',{},dAd,OK)).s,403,'only the built-in member may lock');
  // a lost password can be re-issued: old stops working, new works, active 24h
  const npw=(await call('/api/staff/newpw',{id:itRec.id},dAd,OK));
  assert.equal(npw.s,403,'only the built-in member may re-issue their own password');
  // re-issue for a member: re-add Christine first? she was deleted — use a fresh member
  const add2=(await call('/api/staff/add',{name:'Krizzo',role:'sm',email:'kriz@elitejobs.rw'},dAd,OK));
  assert.equal(add2.s,200);
  const l0=await call('/api/auth/login',{email:'kriz@elitejobs.rw',pass:add2.j.password,dev:dk()});
  assert.equal(l0.s,200,'first password works');
  const npw2=(await call('/api/staff/newpw',{id:add2.j.id},dAd,OK));
  assert.equal(npw2.s,200,'new password issued '+JSON.stringify(npw2.j));
  assert.ok(npw2.j.password&&npw2.j.password!==add2.j.password);
  assert.equal((await call('/api/auth/login',{email:'kriz@elitejobs.rw',pass:add2.j.password,dev:dk()})).s,401,'old password stopped working');
  const l1b=await call('/api/auth/login',{email:'kriz@elitejobs.rw',pass:npw2.j.password,dev:dk()});
  assert.equal(l1b.s,200,'new password works');
  assert.ok(read().staff.find(x=>x.id===add2.j.id).pwAct>Date.now(),'re-issue activates 24 hours');
  assert.equal((await call('/api/staff/delete',{id:add2.j.id},dAd,OK)).s,200);
  // delete: removed from the list, devices wiped, kick queued
  assert.equal((await call('/api/staff/delete',{id:add.j.id},dAd,OK)).s,200);
  const list2=(await call('/api/staff/list',undefined,dAd,OK)).j;
  assert.ok(!list2.find(x=>x.id===add.j.id),'gone from the list');
  assert.ok(read().relogins.some(r=>r.uid===add.j.id&&r.why==='deleted'),'kick queued for the removed member');
  // the owner opens the Hub again on their own computer: straight back in, no password,
  // and any pending update-kick for them is dropped
  const rs=await call('/api/staff/owner-resume',{},dIt);
  assert.equal(rs.s,200,'owner resume '+JSON.stringify(rs.j));
  assert.equal(rs.j.id,itRec.id,'resume returns the built-in member');
  assert.ok(!read().relogins.some(r=>r.uid===itRec.id),'pending update kick for the owner is dropped');
  // a brand-new device on the Hub computer still walks in as the built-in owner
  const rs2=await call('/api/staff/owner-resume',{},dk());
  assert.equal(rs2.s,200,'unknown device walk-in '+JSON.stringify(rs2.j));
  assert.equal(rs2.j.id,itRec.id,'walks in as the built-in owner');
  const devs=JSON.parse(fs.readFileSync(path.join(D,'trusted-devices.json'),'utf8'));
  assert.ok(!Object.values(devs).some(d=>d.uid===add.j.id),'their devices are wiped');
  // PIN and Rehub routes are gone for good
  assert.equal((await call('/api/pin/state',undefined,dAd)).s,200); // stub: need ok only
  assert.deepEqual((await call('/api/pin/state',undefined,dAd)).j,{need:'ok'});
  assert.equal((await call('/api/pin/set',{d:4321},dAd)).s,410);
  const ITx=fs.readFileSync(path.join(D,'it-key.txt'),'utf8').trim();
  const rh=await fetch('http://127.0.0.1:'+PORT+'/api/it/rehub',{headers:{'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dAd,'X-IT-Key':ITx}});
  assert.equal(rh.status,410,'rehub retired for IT too');
  console.log('PASS staffpage.test.js');
  srv.kill();
})().catch(e=>{console.error('FAIL',e);srv.kill();process.exit(1)});
