// Per-position room audit: every one of the Hub's positions can join, every room granted to
// them opens its data without server errors, and the server log stays clean while they work.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert'),{spawn}=require('child_process'),crypto=require('crypto');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'roles-'));
fs.writeFileSync(path.join(D,'data.json'),JSON.stringify({n:200,virgin:true,empSeq:0,staff:[],tickets:[],calls:[],cands:[],ints:[],leaves:[],visitors:[],rooms:[],svc:[],msgs:[],notifs:[],log:[],grants:{},relogins:[],disabled:{}}));
const PORT=23000+Math.floor(Math.random()*900);
const boot=()=>spawn(process.execPath,[path.join(__dirname,'..','server','server.js')],{env:Object.assign({},process.env,{HUB_DATA_DIR:D,PORT:String(PORT)}),stdio:['ignore','pipe','pipe']});
let srv=boot(); let errLog='';
srv.stderr.on('data',d=>{errLog+=d.toString()});
const waitFor=async p=>{for(let i=0;i<80;i++){try{await fetch('http://127.0.0.1:'+PORT+p);return}catch(e){await new Promise(r=>setTimeout(r,100))}}throw new Error('server did not start')};
const dk=()=>crypto.randomBytes(16).toString('hex');
let OK,ADM;
async function call(p,body,dev){const h={'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dev||''};const r=await fetch('http://127.0.0.1:'+PORT+p,{method:body===undefined?'GET':'POST',headers:h,body:body===undefined?undefined:JSON.stringify(body)});let t='';try{t=(await r.text()).slice(0,300)}catch(e){}let j=null;try{j=JSON.parse(t)}catch(e){}return{s:r.status,b:t,j}}
const INTERNAL=/cannot read|is not a function|unexpected token|enoent|eacces|reading '\w+' of|typeerror|undefined is not|refused|ECONN/i;
const ROLES=['admin','it','hr','ops','int','front','rec','cc','sm','rcm','recr','abr','cro','salesm','sales','mktm','mkt','fin','acct','cash','trn','legal','asst'];
const GRANTABLE=['staff','reports','attendance','log','leaves','visitors','tickets','cands','svc','form'];
// every API path the app itself calls as GET (room loaders)
const client=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
const gets=new Set();
for(const m of client.matchAll(/api\(\s*['"](\/api\/[^'"]+)['"]\s*\)/g)) gets.add(m[1].split('?')[0]);
for(const m of client.matchAll(/fetch\(\s*['"](\/api\/[^'"]+)['"]\s*\)/g)) gets.add(m[1].split('?')[0]);
const GETS=[...gets].sort();
(async()=>{
  await waitFor('/api/pin/state').catch(()=>{});
  for(let i=0;i<60&&!fs.existsSync(path.join(D,'office-passcode.txt'));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,400));
  OK=fs.readFileSync(path.join(D,'office-passcode.txt'),'utf8').trim();
  const dAd=dk();
  const ad=(await call('/api/register',{name:'Role Sweep Admin',role:'admin',dev:dAd,fresh:true})).j;
  assert.ok(ad&&ad.id,'admin joins');
  ADM=ad.id;
  const hard=[],review=[],perRole=[];
  for(const role of ROLES){
    // There is only one Admin: the sweep's own operator admin IS this position —
    // run its loaders with its own session (every admin loader must open).
    if(role==='admin'){
      let ok=0;const denies=[];
      for(const p of GETS){const r=await call(p,undefined,dAd);
        if(r.s==='NET'||r.s>=500||INTERNAL.test(r.b))hard.push([role,p,r.s,r.b.slice(0,160)]);
        else if(r.s>=200&&r.s<300)ok++;else if(r.s===403||r.s===404)denies.push(p+'→'+r.s);}
      const vf=await call('/api/vf/me',undefined,dAd), um=await call('/api/urgent/me',undefined,dAd);
      if(vf.s!==200)hard.push([role,'/api/vf/me',vf.s,vf.b.slice(0,120)]);
      if(um.s!==200)hard.push([role,'/api/urgent/me',um.s,um.b.slice(0,120)]);
      perRole.push({role,id:ADM,granted:'all 10 by role',loadersOk:ok,denied:denies.length,sampleDenies:denies.slice(0,6)});
      continue;
    }
    const dev=dk();
    const reg=await call('/api/register',{name:'Pos '+role,role,dev,fresh:true});
    if(reg.s!==200){hard.push([role,'REGISTER',reg.s,reg.b.slice(0,120)]);perRole.push({role,join:'FAIL '+reg.s});continue}
    const uid=reg.j.id;
    // the built-in owner needs no grants — the Staff page refuses them by design
    const builtin=role==='it';
    // every room that can be donated to this position is granted to them
    let granted=0,grantFail=[];
    if(!builtin)for(const room of GRANTABLE){
      const g=await call('/api/grants/set',{uid,room,on:true},dAd);
      if(g.s===200)granted++;else grantFail.push(room+':'+g.s);
      if(g.s!==200&&g.s!==403)hard.push([role,'GRANT '+room,g.s,g.b.slice(0,120)]);
    }
    // open every room the app can open: its loader data must arrive without server errors
    let ok=0;const denies=[];
    for(const p of GETS){
      const r=await call(p,undefined,dev);
      if(r.s==='NET'||r.s>=500||INTERNAL.test(r.b))hard.push([role,p,r.s,r.b.slice(0,160)]);
      else if(r.s>=200&&r.s<300)ok++;
      else if(r.s===403||r.s===404)denies.push(p+'→'+r.s);
    }
    // the two rooms every position can at least OPEN (their rights may be empty)
    const vf=await call('/api/vf/me',undefined,dev), um=await call('/api/urgent/me',undefined,dev);
    if(vf.s!==200)hard.push([role,'/api/vf/me',vf.s,vf.b.slice(0,120)]);
    if(um.s!==200)hard.push([role,'/api/urgent/me',um.s,um.b.slice(0,120)]);
    perRole.push({role,id:uid,granted:builtin?'built-in (needs no grants)':granted+(grantFail.length?' (failed: '+grantFail.join(',')+')':''),loadersOk:ok,denied:denies.length,sampleDenies:denies.slice(0,6)});
  }
  const crashed=srv.exitCode!==null;
  console.log(JSON.stringify({roles:ROLES.length,roomLoaders:GETS.length,hardFails:hard,perRole,
    serverCrashed:crashed,stderr:errLog.split('\n').filter(Boolean).slice(-6)},null,1));
  srv.kill();
  process.exit(hard.length||crashed||errLog.trim()?1:0);
})().catch(e=>{console.error('ROLESWEEP FAIL',e);srv.kill();process.exit(1)});
