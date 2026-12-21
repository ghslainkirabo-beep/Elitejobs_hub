// Health endpoint: IT key required, reports schema/errors/backup age; stored data carries schema 1.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'hlth-'));
const PORT = 22000 + Math.floor(Math.random() * 900);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] });
(async () => {
  for (let i = 0; i < 80 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const OK = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const IT = fs.readFileSync(path.join(D, 'it-key.txt'), 'utf8').trim();
  const get = async h => { const r = await fetch('http://127.0.0.1:' + PORT + '/api/it/health', { headers: h }); return { s: r.status, j: await r.json().catch(() => null) }; };
  assert.equal((await get({ 'X-Office-Key': OK })).s, 401, 'without the IT key');
  assert.equal((await get({ 'X-Office-Key': OK, 'X-IT-Key': 'WRONGKEY12' })).s, 401, 'wrong IT key');
  // create real state first
  const reg = await fetch('http://127.0.0.1:' + PORT + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Office-Key': OK },
    body: JSON.stringify({ name: 'Health Owner', role: 'it', dev: require('crypto').randomBytes(16).toString('hex'), fresh: true })
  });
  assert.equal(reg.status, 200, 'owner joins so state exists');
  const ok = await get({ 'X-Office-Key': OK, 'X-IT-Key': IT });
  assert.equal(ok.s, 200, 'with the IT key');
  assert.equal(ok.j.ok, true);
  assert.equal(ok.j.schema, 1, 'state is on schema 1');
  assert.equal(ok.j.unexpectedErrors, 0, 'no unexpected errors on a clean boot');
  assert.equal(typeof ok.j.uptime, 'number');
  assert.ok(ok.j.backupAgeMs !== null && ok.j.backupAgeMs >= 0, 'backup age reported');
  const st = JSON.parse(fs.readFileSync(path.join(D, 'data.json'), 'utf8'));
  assert.equal(st.schema, 1, 'stored data carries the schema stamp');
  srv.kill(); console.log('ALL PASS'); process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
