// Burn protection: only the IT key can change S.burns; every client can read it.
// Burns cut a single room off for one position — the same protection class as
// whole-position `disabled`, which non-IT clients also may not write.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'burn-'));
const PORT = 24500 + Math.floor(Math.random() * 400);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] });
let stderr = '';
srv.stderr.on('data', d => { stderr += String(d); });
const BASE = 'http://127.0.0.1:' + PORT + '/';
(async () => {
  for (let i = 0; i < 80 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const OK = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const IT = fs.readFileSync(path.join(D, 'it-key.txt'), 'utf8').trim();
  const reg = await fetch(BASE + 'api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Office-Key': OK },
    body: JSON.stringify({ name: 'Burn Owner', role: 'admin', dev: require('crypto').randomBytes(16).toString('hex'), fresh: true })
  });
  assert.equal(reg.status, 200, 'owner joins so state exists');
  const put = async (burns, itKey) => {
    const h = { 'Content-Type': 'application/json', 'X-Office-Key': OK };
    if (itKey) h['X-IT-Key'] = IT;
    const r = await fetch(BASE + 'api/state', { method: 'PUT', headers: h, body: JSON.stringify({ burns }) });
    assert.equal(r.status, 204, 'state PUT answers 204 No Content');
  };
  const getBurns = async () => (await (await fetch(BASE + 'api/state', { headers: { 'X-Office-Key': OK } })).json()).burns;

  // fresh state starts with an empty burn book
  assert.deepEqual(await getBurns(), {}, 'fresh state has no burns');
  // a client without the IT key cannot burn anything
  await put({ admin: ['Urgent hiring'] }, false);
  assert.deepEqual(await getBurns(), {}, 'non-IT write is stripped');
  // with the IT key the burn lands and is readable by everyone
  await put({ admin: ['Urgent hiring'] }, true);
  assert.deepEqual(await getBurns(), { admin: ['Urgent hiring'] }, 'IT write persists');
  // and a later non-IT write cannot alter or clear it
  await put({ admin: ['HACKED'], ops: ['Dashboard'] }, false);
  assert.deepEqual(await getBurns(), { admin: ['Urgent hiring'] }, 'burns stay locked for non-IT');
  // the file on disk carries it too (survives restarts)
  const onDisk = JSON.parse(fs.readFileSync(path.join(D, 'data.json'), 'utf8')).burns;
  assert.deepEqual(onDisk, { admin: ['Urgent hiring'] }, 'burn persisted to data.json');
  assert.ok(!/unexpected error/i.test(stderr), 'server stderr stays clean: ' + stderr.slice(0, 200));
  srv.kill(); console.log('ALL PASS (burn book is IT-only to write, readable by all)');
  process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
