// Bad query input must answer 400 with the validator's message — never hang the
// request (the client would spin on "Loading…") and never count as a server error.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'vhang-'));
const PORT = 23000 + Math.floor(Math.random() * 900);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] });
let stderr = '';
srv.stderr.on('data', d => { stderr += String(d); });
const BASE = 'http://127.0.0.1:' + PORT + '/';
const T = 5000; // a hung route fails the test instead of stalling it forever
(async () => {
  for (let i = 0; i < 80 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const OK = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const H = { 'X-Office-Key': OK };
  const hit = async (u, h) => {
    const r = await fetch(BASE + u, { headers: h || H, signal: AbortSignal.timeout(T) });
    return { s: r.status, t: await r.text() };
  };
  // each of these used to throw out of the route: no response, request hangs forever
  const cases = [
    ['api/admin/overview?period=zzz', 'Unknown period.'],
    ['api/admin/overview?date=not-a-day', 'Bad day.'],
    ['api/admin/report?id=%21%21', 'Bad report.'],
    ['api/att/day?day=nope', 'Bad day.']
  ];
  for (const [u, msg] of cases) {
    const r = await hit(u);
    assert.equal(r.s, 400, u + ' answers 400 (got ' + r.s + ')');
    const j = JSON.parse(r.t);
    assert.equal(j.error, msg, u + ' carries the validator message (got ' + JSON.stringify(j) + ')');
  }
  // clean requests still succeed with the same validation applied
  const good = await hit('api/admin/overview?period=daily');
  assert.equal(good.s, 200, 'valid period still works');
  // no-key access is still refused before any route runs
  const nokey = await fetch(BASE + 'api/admin/overview?period=zzz', { signal: AbortSignal.timeout(T) });
  assert.equal(nokey.status, 401, 'without the office key');
  // the safety net must not have counted these as unexpected server errors
  const health = await (await fetch(BASE + 'api/it/health', { headers: Object.assign({ 'X-IT-Key': fs.readFileSync(path.join(D, 'it-key.txt'), 'utf8').trim() }, H), signal: AbortSignal.timeout(T) })).json();
  assert.equal(health.unexpectedErrors, 0, 'bad input never becomes an unexpected error');
  assert.ok(!/unexpected error/i.test(stderr), 'server stderr stays clean: ' + stderr.slice(0, 200));
  srv.kill(); console.log('ALL PASS (' + cases.length + ' bad-input routes answered 400 instead of hanging)');
  process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
