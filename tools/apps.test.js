// Applications cycle: statuses from the other rooms, the office's moves, results, appeals and withdrawals from the website.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-')), acts = [], site = { acts: [], acked: [], got: [] };
fs.writeFileSync(path.join(D, 'urgent-apps.json'), JSON.stringify([
  { id: 'UA-ABCDEF12', post: 'P1', title: 'Waiter', created: 1000, data: { name: 'Aline Uwase', phone: '0788123456', position: 'Waiter', mid: 'M1' }, status: 'new' },
  { id: 'UA-ZZZZZZ99', post: 'P1', title: 'Waiter', created: 900, data: { name: 'Jean Bosco', phone: '0722000111', position: 'Waiter' }, status: 'done', outcome: 'coming' }]));
fs.writeFileSync(path.join(D, 'inquiries.json'), JSON.stringify([{ id: 'IQ-1', title: 'Cashier', name: 'Eric M', phone: '0733555666', mid: 'M2', created: 800, status: 'open' }]));
const urgent = { allApps: () => JSON.parse(fs.readFileSync(path.join(D, 'urgent-apps.json'))), remote: async (p, o = {}) => {
  if (p === '/api/hub/app-acts') return { json: async () => ({ acts: site.acts }) };
  if (p === '/api/hub/app-acts/ack') { site.acked.push(...JSON.parse(o.body).ids); site.acts = []; return { json: async () => ({ ok: true }) }; }
  if (p === '/api/hub/app-status') { site.got.push(...JSON.parse(o.body).items); return { json: async () => ({ ok: true }) }; }
  throw new Error('unexpected ' + p); } };
const A = require('../server/apps.js')({ DATA_DIR: D, urgent, rightsOf: () => ({}), appendActivity: a => acts.push(a.text), broadcast: () => {} });
const HR = { id: 'h', name: 'Hirwa', role: 'hr' }, SALES = { id: 's', name: 'Sam', role: 'sales' }, ADMIN = { id: 'a', name: 'Boss', role: 'admin' };
(async () => {
  assert.throws(() => A.view(SALES), /Applications are for/);
  let v = A.view(HR); assert.equal(v.total, 3); assert.equal(v.counts.submitted, 2); assert.equal(v.counts.shortlisted, 1, 'a “coming on site” call is Shortlisted');
  assert.equal(v.list[0].ref, 'U-ABCDEF', 'same reference as the website');
  assert.throws(() => A.setStatus(HR, { id: 'UA-ABCDEF12', st: 'hired' }), /next step is Reviewing or Rejected/);
  A.setStatus(HR, { id: 'UA-ABCDEF12', st: 'reviewing' }); A.setStatus(HR, { id: 'UA-ABCDEF12', st: 'shortlisted' }); A.setStatus(HR, { id: 'UA-ABCDEF12', st: 'interview' });
  A.setResult(HR, { id: 'UA-ABCDEF12', s20: 14.5, note: 'Good with guests', share: true });
  A.setStatus(HR, { id: 'UA-ABCDEF12', st: 'rejected', note: 'Another candidate was chosen' });
  assert.throws(() => A.setStatus(HR, { id: 'IQ-1', st: 'withdrawn' }), /Only the applicant withdraws/);
  // the website: the applicant appeals the rejection; another withdraws
  site.acts = [{ id: 'X1', ref: 'U-ABCDEF', uid: 'M1', act: 'appeal', text: 'I have 3 years of experience', t: 5 }, { id: 'X2', ref: 'IQ-1', uid: 'M2', act: 'withdraw', t: 6 }, { id: 'X3', ref: 'IQ-1', uid: 'SOMEONE-ELSE', act: 'appeal', t: 7 }];
  await A.pull(); assert.deepEqual(site.acked, ['X1', 'X2', 'X3']);
  v = A.view(HR, { st: 'appeals' }); assert.equal(v.appeals, 1); assert.equal(v.list[0].appeal.text, 'I have 3 years of experience');
  assert.equal(A.view(HR, { st: 'withdrawn' }).list[0].id, 'IQ-1');
  A.answerAppeal(HR, { id: 'UA-ABCDEF12', accept: true, answer: 'We will look again' });
  assert.equal(A.view(HR, { q: 'aline' }).list[0].st, 'reviewing'); assert.equal(A.view(HR, { q: 'aline' }).list[0].appeal.st, 'accepted');
  // only applications from an account go to the website, with the shared result
  await A.push(); const g = site.got.find(x => x.ref === 'U-ABCDEF'); assert.equal(g.uid, 'M1'); assert.equal(g.st, 'reviewing'); assert.equal(g.result.s20, 14.5); assert.equal(g.appeal.st, 'accepted');
  assert.ok(!site.got.some(x => x.ref === 'U-ZZZZZZ'), 'no account, nothing sent'); const n = site.got.length; await A.push(); assert.equal(site.got.length, n, 'only changes are sent');
  // the other rooms move it further on, never back
  assert.equal(A._t.autoOf('urgent', {}, { push: { qualified: true } }), 'offered'); assert.equal(A._t.autoOf('urgent', {}, { served: { v: true } }), 'hired');
  console.log('ALL PASS'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
