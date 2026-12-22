// Optional access log (HUB_ACCESS_LOG=1): one line per /api response, old days pruned; off by default.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
const PORT = 23000 + Math.floor(Math.random() * 900);
fs.writeFileSync(path.join(D, 'access-2020-01-01.log'), 'ancient\n');   // must be pruned at boot
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT), HUB_ACCESS_LOG: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
(async () => {
  for (let i = 0; i < 80 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const OK = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const H = { 'X-Office-Key': OK };
  assert.equal((await fetch('http://127.0.0.1:' + PORT + '/api/ui-version')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + PORT + '/api/state', { headers: H })).status, 200);
  await new Promise(r => setTimeout(r, 300));
  const today = 'access-' + new Date().toISOString().slice(0, 10) + '.log';
  const f = path.join(D, today);
  assert.ok(fs.existsSync(f), 'today’s log exists');
  const txt = fs.readFileSync(f, 'utf8');
  assert.ok(txt.includes('/api/ui-version'), 'requests are recorded');
  assert.ok(/\s200\s/.test(txt), 'with their status');
  assert.ok(!fs.existsSync(path.join(D, 'access-2020-01-01.log')), 'old days pruned');
  srv.kill(); console.log('ALL PASS'); process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
