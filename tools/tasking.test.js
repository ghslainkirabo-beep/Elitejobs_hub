// Tasking: Admin grants Self tasking; tasks go to people or whole positions; Approve → work → Submit;
// proof is checked by the Hub itself; interview cards move at 18:00; several interviewers are averaged.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-')), acts = [], notes = [];
const STAFF = [{ id: 'a', name: 'Boss', role: 'admin' }, { id: 'h', name: 'Hirwa', role: 'hr' }, { id: 'c1', name: 'Cyiza', role: 'cc' }, { id: 'c2', name: 'Claude N', role: 'cc' },
  { id: 'i1', name: 'Kaliza', role: 'int' }, { id: 'i2', name: 'Kalekezi', role: 'int' }, { id: 't', name: 'Tech', role: 'it' }, { id: 'x', name: 'Gone', role: 'cc', left: true }];
const T = require('../server/tasking.js')({ DATA_DIR: D, staffOf: () => STAFF.filter(x => !x.left), appendActivity: a => acts.push(a.text), broadcast: () => {}, note: (r, t) => notes.push([r, t]) });
const P = id => STAFF.find(x => x.id === id), b64 = s => Buffer.from(s).toString('base64');
(async () => {
  // access: only Admin grants; without a grant nobody gives tasks
  assert.equal(T.me(P('h')).can, false);
  await assert.rejects(T.create(P('h'), { title: 'Call them', kind: 'calls', roles: ['cc'], list: 'Aline 0788123456' }), /hasn’t given you Self tasking/);
  assert.throws(() => T.grant(P('h'), { uid: 'h', on: true }), /Only Admin/);
  T.grant(P('a'), { uid: 'h', on: true }); assert.equal(T.me(P('h')).can, true);
  assert.ok(T.access(P('a')).people.find(x => x.id === 'h').on);
  assert.ok(!T.me(P('h')).people.some(x => x.role === 'admin'), 'a granted person can’t task Admin');

  // calls: a whole position gets it; contacts come from the pasted list and a PDF-less text file
  const list = '1. Aline Uwase, 0788 123 456, aline@mail.com\nJean Bosco 0722-000-111\nnot a contact\nAline again 0788123456';
  const c = await T.create(P('h'), { title: 'Call the receptionist applicants', kind: 'calls', roles: ['cc'], list, files: [{ name: 'more.csv', b64: b64('name,phone\nEric,0733555666\n') }] });
  assert.equal(c.n, 2, 'both Call Center people, not the one who left'); assert.equal(c.contacts, 3, 'duplicates dropped');
  assert.ok(notes.some(([r]) => r === 'u:c1'));
  let m = T.me(P('c1')); assert.equal(m.newCount, 1); const tc = m.tasks[0]; assert.equal(tc.me.st, 'new');
  assert.throws(() => T.call(P('c1'), { id: tc.id, k: tc.contacts[0].k, r: 'coming' }), /Approve the task first/);
  assert.equal(T.accept(P('c1'), tc.id).goes, 'workspace');
  T.call(P('c1'), { id: tc.id, k: tc.contacts[0].k, r: 'coming' }); const pr = T.call(P('c1'), { id: tc.id, k: tc.contacts[1].k, r: 'no-answer' });
  assert.equal(pr.pct, 67); assert.throws(() => T.call(P('c1'), { id: tc.id, k: tc.contacts[2].k, r: 'bogus' }), /Choose what happened/);
  assert.throws(() => T.call(P('i1'), { id: tc.id, k: tc.contacts[0].k, r: 'coming' }), /isn’t given to you/);
  const sb = T.submit(P('c1'), tc.id); assert.equal(sb.pct, 67);
  assert.ok(notes.some(([r, t]) => r === 'u:h' && /submitted/.test(t)) && notes.some(([r]) => r === 'admin'), 'starter and Admin are told');
  assert.throws(() => T.submit(P('c1'), tc.id), /already submitted/);
  assert.equal(T.me(P('h')).given[0].people.find(x => x.uid === 'c1').st, 'submitted');

  // outside: proof is checked by the Hub. A tiny local server stands in for the website.
  const srv = http.createServer((q, r) => { r.writeHead(q.url === '/ok' ? 200 : 404); r.end('x'); }).listen(0); const port = srv.address().port;
  const o = await T.create(P('a'), { title: 'Website mobilisation', kind: 'outside', people: ['t'], items: [{ text: 'New Training page live', proof: 'link' }, { text: 'Send the invitation emails', proof: 'number', target: 4 }, { text: 'Talk to the designer', proof: 'tick' }] });
  T.accept(P('t'), o.id);
  const bad = await T.proof(P('t'), { id: o.id, k: 'I0', v: `http://example.invalid.localtest/` }); assert.equal(bad.check.ok, false);
  // the check refuses private addresses, so test the reachability rule through checkProof directly
  const okL = await T._t.checkProof({ proof: 'link' }, { v: `http://127.0.0.1:${port}/ok` }); assert.equal(okL.ok, false, 'private addresses are not checked');
  const n1 = await T.proof(P('t'), { id: o.id, k: 'I1', v: '500' }); assert.equal(n1.check.part, 0.5, 'a bare number is only half');
  const n2 = await T.proof(P('t'), { id: o.id, k: 'I1', v: '4', file: { name: 'sent.txt', b64: b64('a@x.com\nb@x.com\nc@x.com\nd@x.com\n') } }); assert.equal(n2.check.ok, true); assert.match(n2.check.why, /counted 4/);
  const tk = await T.proof(P('t'), { id: o.id, k: 'I2' }); assert.equal(tk.check.part, 0.5);
  T.report(P('t'), { id: o.id, text: 'Built the page and sent the emails today.' });
  const so = T.submit(P('t'), o.id); assert.equal(so.pct, Math.round(((0 + 1 + 0.5) / 3 * 0.8 + 0.2) * 100)); srv.close();
  assert.throws(() => T.report(P('t'), { id: o.id, text: 'more more more' }), /already submitted/);

  // interview: two interviewers, each with their own card; the final mark is the average
  const iv = await T.create(P('h'), { title: 'Receptionist interviews', kind: 'interview', roles: ['int'], position: 'Receptionist' });
  for (const id of ['i1', 'i2']) { assert.equal(T.accept(P(id), iv.id).goes, 'upcoming'); T.intStart(P(id), { id: iv.id, date: '2026-11-21' }); }
  T.intAdd(P('i1'), { id: iv.id, name: 'Kirabo Ange', phone: '0788 111 222' });
  assert.throws(() => T.intAdd(P('i1'), { id: iv.id, name: 'Kirabo A', phone: '0788111222' }), /already on your card/);
  T.intAdd(P('i2'), { id: iv.id, name: 'Kirabo Ange', phone: '+250788111222' });
  let k1 = T.me(P('i1')).tasks.find(t => t.id === iv.id).me.int.recs[0].k, k2 = T.me(P('i2')).tasks.find(t => t.id === iv.id).me.int.recs[0].k;
  assert.equal(T.intMark(P('i1'), { id: iv.id, k: k1, scores: [3, 3, 3, 3, 3] }).s20, 12);
  assert.equal(T.intMark(P('i2'), { id: iv.id, k: k2, scores: [3, 3, 3, 3.5, 3] }).s20, 12.4);
  T.intFinish(P('i1'), iv.id); assert.throws(() => T.intAdd(P('i1'), { id: iv.id, name: 'Late Person' }), /Interview remarks/);
  T.intRewind(P('i1'), iv.id); T.intAdd(P('i1'), { id: iv.id, name: 'Late Person', phone: '0722333444' });
  T.submit(P('i1'), iv.id); T.submit(P('i2'), iv.id);
  const F = T.me(P('h')).given.find(t => t.id === iv.id).finals; assert.equal(F.length, 1); assert.equal(F[0].final, 12.2);
  assert.match(F[0].ref, /Kirabo Ange · 21 Nov 2026 · Receptionist · Kaliza 12\/20, Kalekezi 12.4\/20 · final 12.2\/20/);
  assert.ok(notes.some(([, t]) => /final marks are ready/.test(t)));

  // 18:00: a card still in Upcoming moves to Interview remarks
  const day = Date.UTC(2026, 10, 21, 7, 0); assert.equal(T._t.at18(day), Date.UTC(2026, 10, 21, 16, 0), '18:00 Kigali is 16:00 UTC');
  const iv2 = await T.create(P('a'), { title: 'Waiter interviews', kind: 'interview', people: ['i1'], position: 'Waiter' });
  T.accept(P('i1'), iv2.id); T.intStart(P('i1'), { id: iv2.id });
  const raw = JSON.parse(fs.readFileSync(path.join(D, 'tasking.json'))); raw.tasks.find(t => t.id === iv2.id).asg.i1.int.since = Date.now() - 2 * 864e5; fs.writeFileSync(path.join(D, 'tasking.json'), JSON.stringify(raw));
  assert.equal(T.me(P('i1')).tasks.find(t => t.id === iv2.id).me.int.phase, 'rem');

  // cancelling keeps the record; only the giver or Admin can
  assert.throws(() => T.cancel(P('t'), iv2.id), /Only the person who gave/); T.cancel(P('a'), iv2.id);
  assert.ok(!T.me(P('i1')).tasks.some(t => t.id === iv2.id)); assert.ok(T.me(P('a')).given.some(t => t.id === iv2.id && t.cancelled));
  // files: only people on the task or its giver
  const tf = T.me(P('h')).given.find(t => t.id === c.id).files[0]; assert.throws(() => T.file(P('t'), c.id, tf.k), /Not allowed/); assert.ok(T.file(P('c2'), c.id, tf.k).path);
  // the daily report lists the person's tasks, each with the Hub's check and what they reported
  const R = T.reportFor('t', Date.now() - 864e5, Date.now() + 1000); assert.equal(R[0].title, 'Website mobilisation'); assert.ok(R[0].reps[0].includes('Built the page'));
  const txt = T.reportText(R); assert.match(txt, /TASKS \(Tasking\)/); assert.match(txt, /Checked by the Hub: \d+%/);
  assert.equal(T.reportFor('c1', Date.now() - 864e5, Date.now() + 1000)[0].calls, 2);
  console.log('ALL PASS'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
