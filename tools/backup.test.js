// Nightly backup: dated folders under data/backups, data files only, newest `keep` retained.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const mk = require('../server/backup.js');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
fs.writeFileSync(path.join(D, 'data.json'), '{"a":1}');
fs.writeFileSync(path.join(D, 'activity.jsonl'), 'x\n');
fs.writeFileSync(path.join(D, 'it-key.txt'), 'K');
fs.mkdirSync(path.join(D, 'urgent-photos'));
fs.writeFileSync(path.join(D, 'urgent-photos', 'p.json'), '{}');   // media stays out
fs.writeFileSync(path.join(D, 'server.log'), 'noise');             // logs stay out
let t = Date.parse('2026-12-17T10:00:00Z');
const b = mk({ DATA_DIR: D, keep: 3, now: () => t });
const r = b.run();
assert.equal(r.files, 3, 'json/jsonl/txt copied — no directories, no logs');
assert.ok(fs.existsSync(path.join(D, 'backups', r.at, 'data.json')), 'snapshot holds the data file');
assert.ok(!fs.existsSync(path.join(D, 'backups', r.at, 'server.log')), 'no log in the snapshot');
for (let i = 0; i < 4; i++) { t += 864e5; b.run(); }
assert.equal(b.dirs().length, 3, 'keeps only the newest 3 snapshots');
const newest = b.dirs().slice(-1)[0];
assert.ok(fs.existsSync(path.join(D, 'backups', newest, 'it-key.txt')), 'keys restored too');
console.log('ALL PASS'); process.exit(0);
