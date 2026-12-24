// HTTP proof for the interview-side routes: recipient details edit, score editing,
// remarks day/search filters through the query string, and the auto-update policy —
// a walk-in recipient with the same phone as an existing client card updates that card
// in place (no confirmation), moving an applied person on to “interview”.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'vf5-'));
const PORT = 24000 + Math.floor(Math.random() * 900);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')],
  { env: Object.assign({}, process.env, { HUB_DATA_DIR: D, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] });
let stderr = '';
srv.stderr.on('data', d => { stderr += String(d); });
const BASE = 'http://127.0.0.1:' + PORT + '/';
const T = 8000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = new Date(Date.now() + 72e5).toISOString().slice(0, 10);
(async () => {
  for (let i = 0; i < 100 && !fs.existsSync(path.join(D, 'office-passcode.txt')); i++) await sleep(100);
  const office = fs.readFileSync(path.join(D, 'office-passcode.txt'), 'utf8').trim();
  const dev = require('crypto').randomBytes(32).toString('hex');
  let r = await fetch(BASE + 'api/register', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Office-Key': office }, body: JSON.stringify({ name: 'Flow Owner', role: 'admin', dev, fresh: true }), signal: AbortSignal.timeout(T) });
  const owner = await r.json();
  const H = { 'Content-Type': 'application/json', 'X-Office-Key': office, 'X-Dev-Key': dev, 'X-Me-Id': owner.id };
  const call = async (u, body) => {
    const res = await fetch(BASE + u.replace(/^\//, ''), { method: body === undefined ? 'GET' : 'POST', headers: H, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(T) });
    let j = null; try { j = await res.json(); } catch (e) {}
    return { s: res.status, j };
  };
  // an interviewer on the panel (admins are excluded from the panel by design)
  r = await fetch(BASE + 'api/staff/add', { method: 'POST', headers: H, body: JSON.stringify({ name: 'Int One', role: 'int', email: 'int1@x.rw' }), signal: AbortSignal.timeout(T) });
  const int1 = await r.json();
  const INT = int1.id || (int1.staff && int1.staff.id);
  assert.ok(INT, 'the interviewer got an id: ' + JSON.stringify(int1).slice(0, 200));
  // ---- seed an Upcoming vacancy directly in the vflow store (both rows already marked) ----
  const VAC = 'VAC-SEED01';
  const now = Date.now();
  fs.writeFileSync(path.join(D, 'vflow.json'), JSON.stringify({ vacs: [{
    id: VAC, title: 'Seeded Guard', need: 1, employer: '', loc: 'Kigali', pay: '', desc: '', reqs: '',
    rules: { cv: false, dip: false, gender: 'any' }, closeAt: 0,
    starter: { id: owner.id, name: owner.name, t: now }, created: now - 1000,
    stage: 'upcoming', post: null, call: null,
    hr: { keep: [{ app: 'K1', name: 'Keep One', phone: '0788000001' }] },
    int: { t: now + 400 * 864e5, cands: { K1: {
      app: 'K1', name: 'Keep One', phone: '0788000001', wa: '', email: '', lives: '', gender: '',
      position: 'Seeded Guard', vac: VAC, added: { id: owner.id, name: owner.name, t: now },
      walkin: false, status: 'done', mode: 'seq', final: 16, day: today,
      rows: { [INT]: { uid: INT, name: 'Int One', topic: '', scores: [4, 4], s20: 16, t: now },
              [owner.id]: { uid: owner.id, name: owner.name, topic: '', scores: [4, 4], s20: 16, t: now } },
      order: [INT, owner.id] } } },
    hist: [], closesAt: now + 36e5 }] }));
  // ---- 1 · score editing over HTTP: the owner’s own row changes and the final follows ----
  let res = await call('/api/vf/score', { id: VAC, app: 'K1', scores: [5, 5] });
  assert.equal(res.s, 200, 'editing your own marked row answers 200: ' + JSON.stringify(res.j));
  assert.equal(res.j.s20, 20, 'new marks land (got ' + res.j.s20 + ')');
  res = await call('/api/vf/upcoming');
  let c = res.j.vacs[0].cands.find(x => x.app === 'K1');
  assert.equal(c.rows[owner.id].scores.join(','), '5,5', 'the stored row changed');
  assert.equal(c.final, 18, 'final follows both rows (20 + 16)/2');
  // ---- 2 · recipient details stay editable while the interview is open ----
  res = await call('/api/vf/candedit', { id: VAC, app: 'K1', name: 'Keep Two', phone: '0788 555 444', wa: true, lives: 'Gasabo', gender: 'm' });
  assert.equal(res.s, 200, 'candedit answers 200: ' + JSON.stringify(res.j));
  res = await call('/api/vf/upcoming');
  c = res.j.vacs[0].cands.find(x => x.app === 'K1');
  assert.equal(c.name, 'Keep Two'); assert.equal(c.phone, '0788 555 444');
  assert.equal(c.wa, '0788 555 444'); assert.equal(c.lives, 'Gasabo'); assert.equal(c.gender, 'm');
  res = await call('/api/vf/candedit', { id: VAC, app: 'K1', name: 'K', phone: '0788 555 444' });
  assert.equal(res.s, 400, 'a too-short name is refused: ' + JSON.stringify(res.j));
  // ---- 3 · auto-update policy: same phone → the client card updates itself, no confirmation ----
  r = await fetch(BASE + 'api/state', { headers: H, signal: AbortSignal.timeout(T) });
  const st = await r.json();
  st.cands = (st.cands || []).concat([{ id: 'W-SEED', name: 'Served Person', phone: '0788 777 888', src: 'walk-in', st: 'applied', t: now, by: owner.id }]);
  r = await fetch(BASE + 'api/state', { method: 'PUT', headers: H, body: JSON.stringify(st), signal: AbortSignal.timeout(T) });
  assert.ok(r.status === 204 || r.ok, 'state saved: ' + r.status);
  res = await call('/api/vf/cand', { id: VAC, walk: { name: 'Served Person', phone: '0788 777 888', email: '', lives: '', gender: '', wa: true } });
  assert.equal(res.s, 200, 'the walk recipient joined the interview: ' + JSON.stringify(res.j));
  r = await fetch(BASE + 'api/state', { headers: H, signal: AbortSignal.timeout(T) });
  const st2 = await r.json();
  const hit = (st2.cands || []).find(x => x.id === 'W-SEED');
  assert.ok(hit, 'the client card still exists — no duplicate was created');
  assert.equal((st2.cands || []).filter(x => x.phone === '0788 777 888').length, 1, 'still exactly one card for that phone');
  assert.equal(hit.st, 'interview', 'an applied person who got interviewed moves on to interview');
  assert.ok(hit.upd && hit.upd >= now, 'the card carries an update time');
  // ---- 4 · Interview remarks filters through the query string ----
  const db = JSON.parse(fs.readFileSync(path.join(D, 'vflow.json'), 'utf8'));
  db.vacs[0].stage = 'remarks';
  db.vacs[0].remarks = { t: now + 10, day: today, why: 'moved at 17:30', by: 'Hub' };
  db.vacs[0].int.cands.K1.status = 'done';
  fs.writeFileSync(path.join(D, 'vflow.json'), JSON.stringify(db));
  res = await call('/api/vf/remarks?day=' + today + '&q=');
  assert.equal(res.s, 200); assert.equal(res.j.vacs.length, 1, 'today + empty search keeps the card');
  assert.ok((res.j.days || []).some(x => x.d === today), 'days list carries the chips');
  res = await call('/api/vf/remarks?day=1999-01-01&q=');
  assert.equal(res.j.vacs.length, 0, 'another day is empty');
  res = await call('/api/vf/remarks?day=&q=seed');
  assert.equal(res.j.vacs.length, 1, 'position search matches');
  res = await call('/api/vf/remarks?day=&q=zzzz');
  assert.equal(res.j.vacs.length, 0, 'position search misses');
  // editing still works from Interview remarks (the card must not wash away)
  res = await call('/api/vf/score', { id: VAC, app: 'K1', scores: [3, 3] });
  assert.equal(res.s, 200, 'marks stay editable in Interview remarks');
  res = await call('/api/vf/remarks?day=&q=');
  assert.equal(res.j.vacs.length, 1, 'the card is still there after the edit');
  assert.equal(res.j.vacs[0].cands[0].rows[owner.id].scores.join(','), '3,3');
  assert.ok(!/unexpected error/i.test(stderr), 'server stderr stays clean: ' + stderr.slice(0, 200));
  srv.kill();
  console.log('ALL PASS (score edit, recipient edit, auto-update by phone, remarks query filters)');
  process.exit(0);
})().catch(e => { srv.kill(); console.error(e); process.exit(1); });
