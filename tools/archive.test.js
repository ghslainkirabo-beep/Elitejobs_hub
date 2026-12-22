// REAL INTEGRATION: the Hub's Urgent module reading the closed-vacancy archive from the real website (run locally, temporary database).
// Needs the website preview copy:  WEBSITE_DIR=/path/to/website  node tools/archive.test.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), { DatabaseSync } = require('node:sqlite');
(async () => {
  const W = process.env.WEBSITE_DIR; if (!W) { console.log('SKIPPED: set WEBSITE_DIR to the website folder'); process.exit(0); }
  const { startServer, api } = await import(path.join(W, 'tests/e2e/harness.mjs')); const srv = await startServer({ port: 8810 });
  try {
    const HUB = { Authorization: 'Bearer test-hub-token' }, mk = t => api('/api/hub/posts', { method: 'POST', headers: HUB, body: { title: t, kind: 'card', meta: { loc: 'Kigali' }, expires: Date.now() + 5 * 864e5 } });
    await mk('Closed Cashier'); await mk('Open Waiter'); await mk('Old Cook');
    let d1; for (const f of fs.readdirSync(srv.dir, { recursive: true }).map(String).filter(x => x.endsWith('.sqlite'))) { const d = new DatabaseSync(path.join(srv.dir, f)); if (d.prepare("SELECT 1 FROM sqlite_master WHERE name='posts'").get()) { d1 = d; break; } }
    d1.exec('PRAGMA busy_timeout=5000'); const set = (t, ms) => d1.prepare('UPDATE posts SET expires=? WHERE title=?').run(ms, t);
    set('Closed Cashier', Date.now() - 10 * 864e5); set('Old Cook', Date.now() - 95 * 864e5);
    const D = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-')); fs.writeFileSync(path.join(D, 'urgent-config.json'), JSON.stringify({ site: srv.url, token: 'test-hub-token' })); fs.writeFileSync(path.join(D, 'urgent-grants.json'), JSON.stringify({ rv: { review: true } }));
    const U = require('../server/urgent.js')({ DATA_DIR: D, loadState: () => ({ users: [] }), broadcast() {}, appendActivity() {}, secEvent() {} });
    const ADMIN = { id: 'a', name: 'Boss', role: 'admin' }, REV = { id: 'rv', name: 'Rev', role: 'hr' }, NONE = { id: 'n', name: 'Nobody', role: 'hr' };
    assert.deepEqual((await U.archive(ADMIN, '')).posts.map(p => p.title), ['Closed Cashier'], 'Admin sees the closed vacancy, not the open one or the purged one');
    assert.equal((await U.archive(REV, '')).posts.length, 1, 'a person granted Review sees it');
    await assert.rejects(U.archive(NONE, ''), /./, 'a person with no grant is refused'); await assert.rejects(U.archive(null, ''), /Sign in/, 'signed-out is refused');
    assert.equal(d1.prepare("SELECT COUNT(*) n FROM posts WHERE title='Old Cook'").get().n, 0, 'the website purged the 95-day-old post');
    console.log('ALL PASS (REAL INTEGRATION: Hub module + real website + real local D1; the Hub screen and HTTP layer are not exercised)');
  } finally { await srv.stop(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
