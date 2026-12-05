const assert=require('assert'),fs=require('fs');const D=fs.mkdtempSync(require('path').join(require('os').tmpdir(),'cp-'));const sent=[];
const urgent={remote:async(p,o)=>{if(p=='/api/hub/media')return{ok:true,json:async()=>({url:'/api/media/upX1'})};if(p=='/api/hub/fieldpics'){sent.push(JSON.parse(o.body).map);return{ok:true,json:async()=>({ok:true})}}}};
const C=require('../server/catphotos.js')({DATA_DIR:D,urgent,appendActivity:()=>{},broadcast:()=>{},groups:()=>({'field:hospitality':[],'tpl:hosp':[],'job:waiter':[]})});
(async()=>{assert.throws(()=>C.view({name:'S',role:'sales'}),/Category photos are for/);assert.equal(C.view({name:'B',role:'admin'}).groups.length,3);
await C.upload({name:'B',role:'admin',id:'a'},{key:'field:hospitality',mime:'image/jpeg',b64:'xx'});assert.deepEqual(sent.pop(),{'field:hospitality':['/api/media/upX1']});
await assert.rejects(C.upload({name:'B',role:'admin'},{key:'field:nope'}),/Choose a category/);
await C.remove({name:'B',role:'admin'},{key:'field:hospitality',u:'/api/media/upX1'});assert.deepEqual(sent.pop(),{});console.log('ALL PASS');process.exit(0)})().catch(e=>{console.error(e);process.exit(1)});
