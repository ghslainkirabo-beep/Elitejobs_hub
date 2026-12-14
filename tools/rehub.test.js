// Rehub has been retired: every route answers 410, the message says so, and nothing on disk moves.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert'),{spawn}=require('child_process'),crypto=require('crypto');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'rh-'));
fs.writeFileSync(path.join(D,'data.json'),JSON.stringify({n:200,virgin:true,empSeq:0,staff:[{id:'ELR-0001',name:'Ghislain',role:'it',dept:'IT Support',joined:1,last:1,on:true}],tickets:[],calls:[],cands:[],ints:[],leaves:[],visitors:[],rooms:[],svc:[],msgs:[],notifs:[],log:[],grants:{},relogins:[],disabled:{}}));
const PORT=18000+Math.floor(Math.random()*900);
const srv=spawn(process.execPath,[path.join(__dirname,'..','server','server.js')],{env:Object.assign({},process.env,{HUB_DATA_DIR:D,PORT:String(PORT)}),stdio:['ignore','pipe','pipe']});
const dk=()=>crypto.randomBytes(16).toString('hex');
let OK,IT;
async function call(p,body,dev,it){const h={'Content-Type':'application/json','X-Office-Key':OK,'X-Dev-Key':dev||''};if(it)h['X-IT-Key']=IT;const r=await fetch('http://127.0.0.1:'+PORT+p,{method:body===undefined?'GET':'POST',headers:h,body:body===undefined?undefined:JSON.stringify(body)});let j=null;try{j=await r.json()}catch(e){}return{s:r.status,j}}
(async()=>{
  for(let i=0;i<60&&!fs.existsSync(path.join(D,'it-key.txt'));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,400));
  OK=fs.readFileSync(path.join(D,'office-passcode.txt'),'utf8').trim();IT=fs.readFileSync(path.join(D,'it-key.txt'),'utf8').trim();
  const dIT=dk();
  const it=(await call('/api/register',{name:'Ghislain',role:'it',dev:dIT,fresh:true})).j;assert.ok(it.id,'it registered '+JSON.stringify(it));
  // every Rehub route is gone
  const g=await call('/api/it/rehub',undefined,dIT,true);assert.equal(g.s,410);assert.match(g.j.error,/retired/);
  const p=await call('/api/it/rehub',{confirm:'START FRESH'},dIT,true);assert.equal(p.s,410);assert.match(p.j.error,/retired/);
  const r=await call('/api/it/rehub/restore',{id:'ELR-0001'},dIT,true);assert.equal(r.s,410);
  // nothing on disk moved: the member and the candidates are untouched
  const after=JSON.parse(fs.readFileSync(path.join(D,'data.json'),'utf8'));
  assert.equal(after.staff.length,1);assert.equal(after.staff[0].name,'Ghislain');assert.equal(after.adminReserved,undefined);
  console.log('PASS rehub.test.js (retired — 410 everywhere)');
  srv.kill();
})().catch(e=>{console.error('FAIL',e);srv.kill();process.exit(1)});
