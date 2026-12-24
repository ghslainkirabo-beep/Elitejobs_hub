// Vacancy life cycle v4 — the new behaviours:
//  · a take-down time (closeAt) stated with the vacancy: the active list drops it once the time passes
//  · Interview remarks: filter by day and by position search, with the days list for the chips
//  · Edit my marks: the interviewer who marked a person may change the marks while the card sits in
//    Interview remarks (and again after a Rewind back to Upcoming); the final mark follows
//  · Edit recipient details (name/phone/gender/lives/email) while the interview is open or in remarks
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'vf4-'));
const staff = [{ id: 'A', name: 'Admin', role: 'admin' }, { id: 'H', name: 'Hana HR', role: 'hr' }, { id: 'C1', name: 'Cleo Caller', role: 'cc' },
  { id: 'I1', name: 'Ines', role: 'int' }, { id: 'I2', name: 'Ivan', role: 'int' }, { id: 'R', name: 'Rita Recruiter', role: 'rcm' }];
let apps = [];
const urgent = { rights: p => ({ post: p.id === 'H', review: false }), allApps: () => apps,
  outcome: async (p, b) => { const a = apps.find(x => x.id === b.id); Object.assign(a, { status: 'done', outcome: b.outcome }); },
  editPost: async () => ({ ok: true }), remote: async () => ({ ok: true, json: async () => ({}) }) };
const vf = require(path.join(__dirname, '..', 'server', 'vflow.js'))({ DATA_DIR: D, urgent, staffOf: () => staff, stateOf: () => ({}), appendActivity: () => {}, broadcast: () => {}, note: () => {} });
const S = id => staff.find(x => x.id === id);
const throws = async (f, re) => { try { await f(); assert.fail('should refuse'); } catch (e) { assert.match(e.message, re); } };
const set = (id, k) => vf.setGrant(S('A'), { uid: id, key: k, on: true });
const today = new Date(Date.now() + 72e5).toISOString().slice(0, 10);
(async () => {
  set('H', 'start'); set('H', 'post');
  // ---- 1 · take-down time on the posting form ----
  const past = vf.create(S('H'), { title: 'Guard', need: 1, closeAt: Date.now() - 60000 }).vac;
  const soon = vf.create(S('H'), { title: 'Cashier', need: 1, closeAt: Date.now() + 864e5 }).vac;
  const plain = vf.create(S('H'), { title: 'Waiter', need: 1, closeAt: 0 }).vac;
  const act = vf.list(S('A'), 'active').vacs.map(v => v.id);
  assert.ok(!act.includes(past.id), 'a vacancy past its take-down time leaves the active list');
  assert.ok(act.includes(soon.id), 'a vacancy still inside its take-down window stays');
  assert.ok(act.includes(plain.id), 'a vacancy without a take-down time stays');
  // the stored value reaches the cards
  assert.equal(vf.list(S('A'), 'active').vacs.find(v => v.id === soon.id).closeAt, soon.closeAt);
  // ---- walk a card all the way to Interview remarks ----
  const v = vf.create(S('H'), { title: 'Receptionist', need: 2, loc: 'Kigali' }).vac;
  vf.claimPost(S('H'), v.id); vf.posted(S('H'), v.id, 'UJ-4', 'Receptionist', 4, Date.now() + 864e5);
  apps = ['Mina', 'Bosco'].map((n, i) => ({ id: 'a' + i, post: 'UJ-4', status: 'new', data: { name: n, phone: '078800000' + i } }));
  vf.ocOpen(S('C1'), v.id);
  vf.ocClaim(S('C1'), v.id, 'a0', true);
  await vf.ocResult(S('C1'), { id: v.id, app: 'a0', outcome: 'coming' });
  vf.ocClaim(S('C1'), v.id, 'a1', true);
  await vf.ocResult(S('C1'), { id: v.id, app: 'a1', outcome: 'coming' });
  await vf.callApprove(S('C1'), v.id);
  vf.hrOpen(S('H'), v.id); vf.complete(S('H'), v.id);
  vf.intApprove(S('I1'), v.id); vf.intApprove(S('I2'), v.id);
  vf.session(S('I1'), { id: v.id, mode: 'seq', n: 2, ids: ['I2', 'I1'] });
  vf.addCand(S('I1'), v.id, 'a0');
  vf.score(S('I2'), { id: v.id, app: 'a0', scores: [5, 5, 5, 5] });
  vf.score(S('I1'), { id: v.id, app: 'a0', scores: [4, 4, 4, 4] });
  vf.finish(S('I1'), { id: v.id, app: 'a0' });
  vf.pushUp(S('I1'), v.id);
  assert.equal(vf.remarks(S('R'), {}).vacs.length, 1, 'the card sits in Interview remarks');
  // ---- 2 · remarks: day + position filters with a days list ----
  const all = vf.remarks(S('R'), {});
  assert.equal(all.vacs.length, 1); assert.ok(Array.isArray(all.days) && all.days.some(x => x.d === today), 'days list carries today');
  assert.equal(vf.remarks(S('R'), { day: today }).vacs.length, 1, 'filtering by today keeps it');
  assert.equal(vf.remarks(S('R'), { day: '1999-01-01' }).vacs.length, 0, 'another day is empty');
  assert.equal(vf.remarks(S('R'), { q: 'recep' }).vacs.length, 1, 'position search matches');
  assert.equal(vf.remarks(S('R'), { q: 'zzz' }).vacs.length, 0, 'position search misses');
  assert.equal(vf.remarks(S('R'), { day: today, q: 'recep' }).vacs.length, 1, 'day and search together');
  // ---- 3 · edit my marks: the card stays in remarks and the marks change ----
  const before = vf.remarks(S('R'), {}).vacs[0].cands.find(c => c.app === 'a0');
  assert.equal(before.rows.I1.scores.join(','), '4,4,4,4');
  const edit = vf.score(S('I1'), { id: v.id, app: 'a0', scores: [5, 5, 5, 5], topic: 'edited topic' });
  assert.equal(edit.s20, 20, 'the new marks land');
  const after = vf.remarks(S('R'), {}).vacs[0];
  assert.ok(after, 'the vacancy is still in Interview remarks after editing');
  const row = after.cands.find(c => c.app === 'a0');
  assert.equal(row.rows.I1.scores.join(','), '5,5,5,5', 'I1’s row changed');
  assert.equal(row.final, 20, 'the final mark follows the edit');
  assert.ok(row.rows.I1.topic === 'edited topic');
  // each interviewer edits only their own row — someone off the panel is still refused
  const i2edit = vf.score(S('I2'), { id: v.id, app: 'a0', scores: [4, 4, 4, 4] });
  assert.equal(i2edit.s20, 16, 'the second interviewer edits their own row too');
  await throws(() => vf.score(S('C1'), { id: v.id, app: 'a0', scores: [1, 1, 1, 1] }), /interview staff/);
  // put I1’s row back to 4s so the final sits at 16
  vf.score(S('I1'), { id: v.id, app: 'a0', scores: [4, 4, 4, 4] });
  // ---- 4 · Rewind, then edit again from Upcoming ----
  vf.rewind(S('I2'), v.id);
  const again = vf.score(S('I1'), { id: v.id, app: 'a0', scores: [3, 3, 3, 3] });
  assert.equal(again.s20, 12, 'marks stay editable after a rewind back to Upcoming');
  assert.equal(vf.upcoming(S('I1')).vacs[0].cands.find(c => c.app === 'a0').final, 14, 'final follows both rows (12 + 16)/2');
  vf.pushUp(S('I1'), v.id); // back to remarks for the rest of the checks
  // ---- 5 · edit recipient details while the interview is open for changes ----
  await vf.editCand(S('I1'), { id: v.id, app: 'a0', name: 'Mina Keza', phone: '0788 111 222', wa: true, lives: 'Kicukiro', gender: 'f' });
  let c2 = vf.remarks(S('R'), {}).vacs[0].cands.find(c => c.app === 'a0');
  assert.equal(c2.name, 'Mina Keza'); assert.equal(c2.phone, '0788 111 222'); assert.equal(c2.wa, '0788 111 222');
  assert.equal(c2.lives, 'Kicukiro'); assert.equal(c2.gender, 'f');
  await throws(() => vf.editCand(S('I1'), { id: v.id, app: 'a0', name: 'X', phone: '0788 111 222' }), /full name/);
  await throws(() => vf.editCand(S('I1'), { id: v.id, app: 'a0', name: 'Mina Keza', phone: '12' }), /phone number/);
  await throws(() => vf.editCand(S('I1'), { id: v.id, app: 'nope', name: 'Mina Keza', phone: '0788 111 222' }), /No such recipient/);
  // once the recruiter approves, the record is closed for edits
  vf.rmApprove(S('R'), v.id);
  await throws(() => vf.editCand(S('I1'), { id: v.id, app: 'a0', name: 'Mina Keza', phone: '0788 111 222' }), /isn’t open for changes/);
  await throws(() => vf.score(S('I1'), { id: v.id, app: 'a0', scores: [2, 2, 2, 2] }), /isn’t open|closed/);
  console.log('ALL PASS (take-down time, remarks filters, edit my marks ×2 stages, recipient edits)');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
