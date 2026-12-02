// Training & courses in the Hub: who may change courses, what the website gets, and collecting registrations.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'crs-')), acts = [], sent = [];
let site = { courses: null, regs: [{ id: 'CR-1', created: 1, course: 'waiter-basics', title: 'Waiter basics', field: 'hospitality', session: 'Morning', note: 'hi', name: 'Aline Uwase', phone: '+250788123456', mid: 'U1' }], acked: [] };
const urgent = { remote: async (p, o = {}) => {
  if (p === '/api/hub/courses') { site.courses = JSON.parse(o.body).courses; return { json: async () => ({ ok: true }) }; }
  if (p === '/api/hub/course-regs') return { json: async () => ({ regs: site.regs }) };
  if (p === '/api/hub/course-regs/ack') { const ids = JSON.parse(o.body).ids; site.acked.push(...ids); site.regs = site.regs.filter(r => !ids.includes(r.id)); return { json: async () => ({ ok: true }) }; }
  throw new Error('unexpected ' + p);
} };
const C = require('../server/courses.js')({ DATA_DIR: D, urgent, appendActivity: a => acts.push(a.text), broadcast: m => sent.push(m) });
const ADMIN = { id: 'a', name: 'Boss', role: 'admin' }, COACH = { id: 't', name: 'Coach', role: 'trn' }, DESK = { id: 'f', name: 'Desk', role: 'front' }, HR = { id: 'h', name: 'Hr', role: 'hr' };
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  assert.throws(() => C.view(HR), /Courses are for/);
  assert.throws(() => C.save(DESK, { title: 'x course' }), /Only Admin, IT or the Training coach/);
  assert.throws(() => C.save(COACH, { title: 'ab' }), /Give the course a name/);
  const a = C.save(COACH, { title: 'Waiter basics', field: 'hospitality', summary: 'Serve guests', learn: 'Greeting\nOrders\n', seats: 2, sessions: 'Morning\nAfternoon', fee: '15,000 RWF', showFee: false, starts: '2026-12-14', status: 'open' }).course;
  assert.equal(a.id, 'waiter-basics'); assert.deepEqual(a.learn, ['Greeting', 'Orders']);
  assert.equal(C.save(ADMIN, { title: 'Waiter basics' }).course.id, 'waiter-basics-2', 'a second course with the same name gets its own link');
  await wait(400);
  assert.equal(site.courses.length, 2); assert.equal(site.courses[0].fee, '', 'the fee stays in the Hub unless shown'); assert.equal(site.courses[0].left, 2);
  assert.equal(C.view(DESK).canEdit, false); assert.equal(C.view(null, true).canEdit, true, 'IT key edits');
  // collecting: the registration arrives, the website deletes its copy, places left go down
  await C.pull(); assert.deepEqual(site.acked, ['CR-1']); assert.equal(C.regView(DESK).regs.length, 1); assert.equal(C.regView(DESK).regs[0].status, 'new');
  await C.pull(); assert.equal(C.regView(DESK).regs.length, 1, 'not collected twice');
  await wait(400); assert.equal(site.courses.find(c => c.id === 'waiter-basics').left, 1);
  assert.throws(() => C.setReg(HR, { id: 'CR-1', status: 'enrolled' }), /Not allowed/);
  C.setReg(DESK, { id: 'CR-1', status: 'enrolled' }); assert.equal(C.regView(ADMIN).regs[0].by, 'Desk');
  // full by itself when the places are taken; a "Not joining" frees the place
  site.regs = [{ id: 'CR-2', created: 2, course: 'waiter-basics', title: 'Waiter basics', name: 'Eric H', phone: '+250788000000' }]; await C.pull(); await wait(400);
  assert.equal(site.courses.find(c => c.id === 'waiter-basics').status, 'full');
  C.setReg(DESK, { id: 'CR-2', status: 'no' }); await wait(400); assert.equal(site.courses.find(c => c.id === 'waiter-basics').status, 'open');
  // closing takes it off the website but keeps it and its registrations
  C.remove(ADMIN, 'waiter-basics-2'); await wait(400); assert.ok(!site.courses.some(c => c.id === 'waiter-basics-2')); assert.equal(C.view(ADMIN).courses.length, 2);
  assert.ok(acts.some(t => /added the course/.test(t)) && acts.some(t => /closed the course/.test(t)) && acts.some(t => /new course registration/.test(t)), 'logged');
  // history: what changed, from what to what, by whom
  C.save(COACH, { id: 'waiter-basics', title: 'Waiter basics', field: 'hospitality', summary: 'Serve guests', learn: 'Greeting\nOrders', seats: 2, sessions: 'Morning\nAfternoon', fee: '15,000 RWF', starts: '2026-12-21', status: 'open' });
  const h = C.view(ADMIN).courses.find(c => c.id === 'waiter-basics').history;
  assert.equal(h[0].what, 'changed'); assert.deepEqual(h[0].changes.map(x => [x.label, x.from, x.to]), [['start date', '2026-12-14', '2026-12-21']]); assert.equal(h[0].by, 'Coach');
  assert.equal(h.at(-1).what, 'added');
  const n = C.view(ADMIN).courses.find(c => c.id === 'waiter-basics').history.length;
  C.save(COACH, { id: 'waiter-basics', title: 'Waiter basics', field: 'hospitality', summary: 'Serve guests', learn: 'Greeting\nOrders', seats: 2, sessions: 'Morning\nAfternoon', fee: '15,000 RWF', starts: '2026-12-21', status: 'open' });
  assert.equal(C.view(ADMIN).courses.find(c => c.id === 'waiter-basics').history.length, n, 'saving with no change records nothing');
  assert.ok(acts.some(t => /start date 2026-12-14 → 2026-12-21/.test(t)), 'the activity log says what changed');
  const steps = C.regView(ADMIN).regs.find(r => r.id === 'CR-1').steps; assert.deepEqual(steps.map(x => x.status), ['new', 'enrolled']); assert.equal(steps[1].by, 'Desk');
  console.log('ALL PASS'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
