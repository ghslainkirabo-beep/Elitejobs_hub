// Staff report designs: the employee's choice is validated, stored, and returned
// to Admin without changing the report text or figures.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'report-style-'));
const staff = [{ id: 'a', name: 'Admin', role: 'admin', dept: 'Admin' }, { id: 'h', name: 'Alice', role: 'hr', dept: 'HR Manager' }];
let state = { staff, notifs: [], sec: [] };
const activity = [];
const office = require('../server/office.js')({
  DATA_DIR: D,
  loadState: () => state,
  commit: s => { state = s; },
  broadcast: () => {},
  activity: () => activity,
  appendActivity: a => activity.push(a),
  ai: { status: () => ({ ready: false }) },
  PORT: 8787,
  extraFor: () => [],
  dailyText: () => ''
});
(async () => {
  const graphite = await office.makeReport('h', 'daily', 'graphite');
  assert.equal(graphite.style, 'graphite');
  assert.equal(office.getReport(graphite.id).style, 'graphite');
  const paper = await office.makeReport('h', 'weekly', 'paper');
  assert.equal(paper.style, 'paper');
  const legacyClient = await office.makeReport('h', 'monthly');
  assert.equal(legacyClient.style, 'aurora', 'older clients get the animated default');
  await assert.rejects(office.makeReport('h', 'annual', 'neon'), /Choose Aurora, Paper, or Graphite/);
  const saved = fs.readFileSync(path.join(D, 'reports.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(saved.map(r => r.style), ['graphite', 'paper', 'aurora']);
  assert.ok(saved.every(r => r.text && r.stats), 'style choice does not replace report content');
  assert.equal(office.myReports('h').find(r => r.id === paper.id).style, 'paper');
  const overview = office.overview('daily');
  assert.equal(overview.positions.hr.find(p => p.id === 'h').report.style, 'graphite');
  console.log('ALL PASS'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
