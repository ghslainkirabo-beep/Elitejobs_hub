// The Urgent hiring room: locked by default (Admin's decision), only Admin or IT change it, every change is logged.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'room-')), acts = [], sent = [];
const U = require('../server/urgent.js')({ DATA_DIR: D, loadState: () => ({ users: [] }), broadcast: m => sent.push(m), appendActivity: a => acts.push(a.text), secEvent: () => {} });
const ADMIN = { id: 'a', name: 'Boss', role: 'admin' }, HR = { id: 'h', name: 'Hr', role: 'hr' };
assert.equal(U.me(HR).room.closed, true, 'locked from the start');
assert.throws(() => U.setRoom(HR, false, false), /Only Admin/);
assert.equal(U.setRoom(ADMIN, false, false).closed, false); assert.equal(U.me(HR).room.closed, false);
assert.equal(U.setRoom(null, true, true).closed, true, 'IT can lock it');
assert.ok(acts.some(t => /opened the Urgent hiring room again/.test(t)) && acts.some(t => /locked the Urgent hiring room/.test(t)), 'logged');
assert.ok(sent.some(m => m.kind === 'room'), 'everyone sees the change live');
console.log('ALL PASS'); process.exit(0);
