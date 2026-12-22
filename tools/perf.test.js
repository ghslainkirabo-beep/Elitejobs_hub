// Performance: a burst of concurrent requests — no 5xx, fast answers, server still healthy after.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-'));
const PORT = 24000 + Math.floor(Math.random() * 900);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] });
(async () => {
  for (let i = 0; i < 80 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const OK = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const H = { 'X-Office-Key': OK };
  const one = async p => {
    const t0 = Date.now();
    const r = await fetch('http://127.0.0.1:' + PORT + p, { headers: H });
    await r.arrayBuffer().catch(() => {});
    return { s: r.status, ms: Date.now() - t0 };
  };
  await one('/api/ui-version'); // warm
  const times = [], codes = [];
  const t0 = Date.now();
  for (let wave = 0; wave < 15; wave++) {
    const batch = [];
    for (let i = 0; i < 20; i++) batch.push(one(i % 2 ? '/api/state' : '/api/ui-version'));
    for (const r of await Promise.all(batch)) { times.push(r.ms); codes.push(r.s); }
  }
  const wall = Date.now() - t0;
  assert.ok(codes.every(s => s < 500), 'no server errors under load: ' + JSON.stringify(codes.filter(s => s >= 500)));
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  assert.ok(p95 < 2000, 'p95 under 2s (was ' + p95 + 'ms)');
  assert.equal((await one('/api/ui-version')).s, 200, 'still healthy afterwards');
  console.log('ALL PASS (' + times.length + ' requests, p95 ' + p95 + 'ms, wall ' + wall + 'ms)');
  srv.kill(); process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
