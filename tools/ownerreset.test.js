// One-time owner reset (v1.9.12): the old built-in IT Support account is removed with its
// email+password sign-in, its devices and its sign-in nudges; the very next person to set up
// becomes the one and only IT Support (built-in owner), and their device walks them in again.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert'),{spawn}=require('child_process'),crypto=require('crypto');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'orr-'));
fs.writeFileSync(path.join(D,'data.json'),JSON.stringify({n:200,virgin:true,empSeq:2,
  staff:[{id:'ELR-0001',name:'M_Issed',role:'it',dept:'IT Support',joined:1,last:1,on:true,builtin:true,email:'old@boss.rw',pw:{t:1}},
         {id:'ELR-0002',name:'Jane Doe',role:'reception',dept:'Receptionist',joined:2,last:2,on:true,email:'jane@office.rw',pw:{t:1}}],
  tickets:[],calls:[],cands:[],ints:[],leaves:[],visitors:[],rooms:[],svc:[],msgs:[],notifs:[],log:[],grants:{},
  relogins:[{uid:'ELR-0001',why:'update',due:Date.now()+999999}],disabled:{}}));
fs.writeFileSync(path.join(D,'trusted-devices.json'),JSON.stringify({deadbeef:{uid:'ELR-0001',ok:true,t:1,last:1},cafebabe:{uid:'ELR-0002',ok:true,t:1,last:1}}));
const PORT=22000+Math.floor(Math.random()*900);
const srv=spawn(process.execPath,[path.join(__dirname,'..','server','server.js')],{env:Object.assign({},process.env,{HUB_DATA_DIR:D,PORT:String(PORT)}),stdio:['ignore','pipe','pipe']});
const dk=()=>crypto.randomBytes(16).toString('hex');
let OK;
async function call(p,body,dev){const h={'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dev||''};
  const r=await fetch('http://127.0.0.1:'+PORT+p,{method:body===undefined?'GET':'POST',headers:h,body:body===undefined?undefined:JSON.stringify(body)});
  let j=null;try{j=await r.json()}catch(e){}return{s:r.status,j}}
const read=()=>JSON.parse(fs.readFileSync(path.join(D,'data.json'),'utf8'));
const readDev=()=>JSON.parse(fs.readFileSync(path.join(D,'trusted-devices.json'),'utf8'));
(async()=>{
  for(let i=0;i<60&&!fs.existsSync(path.join(D,'office-passcode.txt'));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,500));
  OK=fs.readFileSync(path.join(D,'office-passcode.txt'),'utf8').trim();

  // 1) the old IT Support account is gone — with its email sign-in, its device and its nudge
  const s=read();
  assert.ok(!s.staff.some(x=>x.builtin),'old built-in removed');
  assert.ok(!s.staff.some(x=>x.name==='M_Issed'),'old IT Support record removed');
  assert.equal(s.staff.find(x=>x.id==='ELR-0002').email,'jane@office.rw','other staff untouched');
  assert.equal(s.ownerReset,1,'reset marked done (idempotent)');
  assert.ok(!(s.relogins||[]).some(r=>r.uid==='ELR-0001'),'old sign-in nudge cleared');
  const dv=readDev();
  assert.ok(!dv.deadbeef,'old account\u2019s device removed');
  assert.ok(dv.cafebabe,'another person\u2019s device untouched');

  // 2) a fresh person sets up as IT Support and becomes the one and only owner
  const dNew=dk();
  const r1=await call('/api/register',{name:'Fresh Boss',role:'it',dev:dNew,fresh:true});
  assert.equal(r1.s,200,'fresh IT Support registers '+JSON.stringify(r1.j));
  const s2=read(), nb=s2.staff.find(x=>x.id===r1.j.id);
  assert.equal(nb.builtin,true,'the new IT Support is the built-in owner');
  assert.equal(nb.dept,'IT Support','holds the IT Support seat');
  assert.ok(!nb.email,'sets up without an email+password account');

  // 3) still only ONE IT Support
  const r2=await call('/api/register',{name:'Someone Else',role:'it',dev:dk(),fresh:true});
  assert.equal(r2.s,409,'a second IT Support is refused '+JSON.stringify(r2.j));
  assert.ok(/only one IT Support/i.test((r2.j&&r2.j.error)||''),'message says there is only one');

  // 4) the new owner's own device walks straight back in
  const rs=await call('/api/staff/owner-resume',{},dNew);
  assert.equal(rs.s,200,'owner walk-in works after the reset');
  assert.equal(rs.j.id,r1.j.id,'walks in as the new IT Support');

  console.log('PASS ownerreset.test.js');
  srv.kill();process.exit(0);
})().catch(e=>{console.error('FAIL',e);srv.kill();process.exit(1)});
