// Elitejobs Hub server.
// Serves the system to every PC, keeps the one shared company state on disk,
// merges everyone's changes safely, pushes updates to everyone live, and runs
// the AI features.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
// Packaged as an .exe, this file's own folder is read-only, so everything
// the Hub writes lives in DATA_DIR (passed in by electron-main.js).
const DATA_DIR = process.env.HUB_DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const ACTIVITY = path.join(DATA_DIR, 'activity.jsonl');   // full history, for reports
const BUNDLED_UI = path.join(__dirname, 'public');
const LIVE_UI = path.join(DATA_DIR, 'ui-live');   // a deployed update, if any
const PREV_UI = path.join(DATA_DIR, 'ui-prev');   // the version before it, for rollback
const PREVIEW_UI = path.join(DATA_DIR, 'ui-preview'); // THE HUB UPDATE: waiting for IT's approval
const UPDATES = path.join(DATA_DIR, 'updates');   // app installer updates (electron-updater feed)
const SRC_CFG = path.join(DATA_DIR, 'update-source.json');
const HU_LOG = path.join(DATA_DIR, 'hub-update-history.json');
for (const d of [LIVE_UI, PREV_UI, PREVIEW_UI, UPDATES]) fs.mkdirSync(d, { recursive: true });
const ai = require('./ai.js')(DATA_DIR);
const CLOUD_MODE = process.env.HUB_CLOUD === '1';
// The Hub must never die silently: an unexpected throw anywhere (a timer, a socket, a hook)
// is logged in full and the server keeps serving every room.
let unexpectedErrors = 0;
process.on('uncaughtException', e => { unexpectedErrors++; console.error('Hub kept running after an unexpected error:', (e && e.stack) || e); });
process.on('unhandledRejection', e => { unexpectedErrors++; console.error('Hub kept running after a failed async step:', (e && e.stack) || e); });
const migrate = require('./migrate.js')({ DATA_DIR, loadState: () => loadState(), appendActivity: a => appendActivity(a), CLOUD: CLOUD_MODE, onRestored: () => { console.log('Office data received — restarting.'); process.exit(0); } });
const movedTo = () => migrate.movedTo();
const makeLimit = require('./ratelimit.js');
const V = require('./validate.js');
const makeBackup = require('./backup.js');
const { SCHEMA, upgrade: upgradeSchema } = require('./schema.js');
const LIMIT = makeLimit({ windowMs: 60000, max: Number(process.env.HUB_RATE_MAX) || 600 });
let lastBackupMs = 0;
const ACCESS_ON = process.env.HUB_ACCESS_LOG === '1';
const accFile = () => path.join(DATA_DIR, 'access-' + new Date().toISOString().slice(0, 10) + '.log');

// Versions before 1.1 filled the system with demo people and demo activity.
// The system must start virgin, so set any such old data aside (kept, not deleted).
try {
  const old = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (old && !old.virgin) {
    fs.renameSync(DATA_FILE, path.join(DATA_DIR, 'data-before-1.1-demo.json'));
    console.log('Old demo data set aside as data-before-1.1-demo.json; starting clean.');
  }
} catch (e) {}

// ---- keys ----------------------------------------------------------------
function readOrMakeKey(file, len) {
  try { const k = fs.readFileSync(file, 'utf8').trim(); if (k) return k; } catch (e) {}
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I, to avoid typos
  const k = Array.from(crypto.randomBytes(len), b => alphabet[b % alphabet.length]).join('');
  fs.writeFileSync(file, k);
  return k;
}
const OFFICE_KEY = readOrMakeKey(path.join(DATA_DIR, 'office-passcode.txt'), 6);
const IT_KEY = readOrMakeKey(path.join(DATA_DIR, 'it-key.txt'), 10);
console.log('Office passcode: ' + OFFICE_KEY + '   IT key: ' + IT_KEY + '   (saved in ' + DATA_DIR + ')');

// HUB_CLOUD=1: the Hub runs on an internet server behind Cloudflare (Tunnel). Then:
//  - only the tunnel on the same machine can reach it (we listen on 127.0.0.1),
//  - the real caller's address is Cloudflare's CF-Connecting-IP header,
//  - nothing is handed out to "local" callers (every visitor arrives through the local tunnel).
const CLOUD = process.env.HUB_CLOUD === '1';
const sockIp = req => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const realIp = req => { const s = sockIp(req); if (CLOUD && (s === '127.0.0.1' || s === '::1')) { const h = String(req.headers['cf-connecting-ip'] || '').trim(); if (/^[0-9a-fA-F:.]{3,45}$/.test(h)) return h; } return s; };
const isLocal = req => !CLOUD && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const hasOffice = req => req.headers['x-office-key'] === OFFICE_KEY;
const hasIT = req => req.headers['x-it-key'] === IT_KEY;

// ---- state + safe merging ---------------------------------------------------
const POSITIONS = { admin: 'Admin', it: 'IT Support', hr: 'HR Manager', ops: 'Operations', int: 'Interview Officer', front: 'Front Desk', rec: 'Receptionist', cc: 'Call Center', sm: 'Social Media Manager', rcm: 'Recruiting Manager', recr: 'Recruitment Officer', abr: 'Abroad Placement Officer', cro: 'Client Relations Officer', salesm: 'Sales Manager', sales: 'Sales Officer', mktm: 'Marketing Manager', mkt: 'Marketing Officer', fin: 'Finance Manager', acct: 'Accountant', cash: 'Cashier', trn: 'Training & CV Coach', legal: 'Legal & Compliance Officer', asst: 'Office Assistant' };
function blankState() { return { schema: SCHEMA, n: 200, virgin: true, empSeq: 0, staff: [], tickets: [], calls: [], cands: [], ints: [], leaves: [], visitors: [], rooms: [], svc: [], msgs: [], notifs: [], log: [], grants: {}, relogins: [], disabled: {}, burns: {} }; }
let STATE = null;
function loadState() {
  if (STATE) return STATE;
  try { STATE = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { STATE = null; }
  if (STATE && typeof STATE === 'object' && STATE.schema !== SCHEMA) { STATE = upgradeSchema(STATE); try { saveState(STATE); } catch (e) {} }
  return STATE;
}
function saveState(s) {
  STATE = s;
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, DATA_FILE); // atomic: a power cut mid-write can't corrupt the data
}
const keyOf = x => (x && x.id) ? 'id:' + x.id : 't:' + (x && x.t) + '|' + (x && x.text);
// Merge two versions of a list: nothing anyone added is lost, and when two
// people changed the same item, the most recent change (_u) wins.
function mergeList(cur, inc) {
  const incKeys = new Set(inc.map(keyOf));
  const curMap = new Map(cur.map(x => [keyOf(x), x]));
  const onlyCur = cur.filter(x => !incKeys.has(keyOf(x)));
  const merged = inc.map(x => { const o = curMap.get(keyOf(x)); return (o && (o._u || 0) > (x._u || 0)) ? o : x; });
  return onlyCur.concat(merged);
}
function recordActivity(cur, out) {
  const seen = new Set((cur.log || []).map(keyOf));
  const fresh = (out.log || []).filter(x => !seen.has(keyOf(x)));
  if (fresh.length) fs.appendFileSync(ACTIVITY, fresh.map(x => JSON.stringify(x)).join('\n') + '\n');
}
function mergeState(cur, inc, it) {
  if (!cur) cur = blankState();
  const out = Object.assign({}, cur, inc);
  for (const k of Object.keys(inc)) {
    if (Array.isArray(cur[k]) && Array.isArray(inc[k])) out[k] = mergeList(cur[k], inc[k]);
  }
  out.staff = cur.staff ? mergeList(cur.staff, (inc.staff || []).filter(x => cur.staff.some(c => c.id === x.id))) : []; // only the Hub creates staff records
  recordActivity(cur, out);
  for (const k of ['notifs', 'log']) {
    if (Array.isArray(out[k])) out[k] = out[k].sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, k === 'notifs' ? 200 : 150);
  }
  out.n = Math.max(cur.n || 0, inc.n || 0);
  out.empSeq = cur.empSeq || 0;
  out.virgin = true;
  out.sec = cur.sec || [];
  out.rehubEp = cur.rehubEp || 0; out.adminReserved = cur.adminReserved || null; // only Rehub changes these
  out.grants = cur.grants || {}; out.relogins = cur.relogins || []; // server-only: clients never write these
  // Only IT Support (with the IT key) can pause positions or post notices.
  if (!it) { out.disabled = cur.disabled || {}; out.update = cur.update || null; out.burns = cur.burns || {}; }
  out.rev = (cur.rev || 0) + 1;
  return out;
}
function commit(next) { saveState(next); broadcast({ type: 'state', state: next }); }

// ---- people: the Hub issues company IDs, so they are unique ----------------------
function realHolder(s, role) { return (s.staff || []).filter(x => x.role === role && !x.name.includes('@')).sort((a, b) => a.joined - b.joined)[0] || null; }
function register(name, role, devKey, ep, fresh) {
  const s = loadState() || blankState();
  const clean = String(name || '').replace(/[<>&"'`]/g, '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (clean.length < 2 || !POSITIONS[role]) throw new Error('A name and a position are needed.');
  // After Rehub, a saved sign-in from before the reset no longer works: everyone signs in again as new.
  if ((s.rehubEp || 0) > 0 && !fresh && (+ep || 0) < s.rehubEp) throw Object.assign(new Error('The Hub started fresh sign-ins. Please sign in again as a new user.'), { code: 'REHUB' });
  // After Rehub, the Admin position waits for the person who held it.
  if (role === 'admin' && !clean.includes('@') && s.adminReserved && !realHolder(s, 'admin') && s.adminReserved.toLowerCase() !== clean.toLowerCase()) {
    office.secEvent('Someone tried to sign in as “' + clean + '” in Admin, which is kept for ' + s.adminReserved + ' after the Rehub. It was refused.', ['admin', 'it']);
    throw Object.assign(new Error('Admin is kept for ' + s.adminReserved + '. Ask Admin in the Staff page.'), { code: 'ROLE_TAKEN' });
  }
  // Only ONE real Admin and ONE real IT Support. Anyone else in those positions must put
  // @ in their name (e.g. "@Jean"): they are then a separate, lesser account — never the real one.
  if ((role === 'admin' || role === 'it') && !clean.includes('@')) {
    const real = realHolder(s, role);
    if (real && real.name.toLowerCase() !== clean.toLowerCase()) {
      office.secEvent('Someone tried to sign in as “' + clean + '” in ' + POSITIONS[role] + ', which already belongs to ' + real.name + '. It was refused.', ['admin', 'it']);
      throw Object.assign(new Error(POSITIONS[role] + ' already belongs to ' + real.name + '. There is only one ' + POSITIONS[role] + '. Ask Admin to add people in the Staff page.'), { code: 'ROLE_TAKEN' });
    }
  }
  let p = s.staff.find(x => x.name.toLowerCase() === clean.toLowerCase() && x.role === role);
  if (!p) { const by = s.staff.filter(x => !x.left && x.name.toLowerCase() === clean.toLowerCase()); if (by.length === 1) p = by[0]; } // Admin changed their position: same person, new seat
  if (p && p.left) throw new Error('This account was removed from the Hub. Ask Admin.');
  if (p && p.email && !p.builtin) { const rk = String(devKey || ''), rd = rk ? devs()[hashKey(rk)] : null; if (!(rd && rd.uid === p.id && !rd.sus)) throw Object.assign(new Error('This account signs in with email and password now.'), { code: 'MIGRATED' }); } // their OWN device continues the session; a different or new device signs in with email + password
  if (p && p.on === false) throw new Error('Your access is suspended. Ask Admin to enable it again.');
  if (p && p.role !== role) { p.role = role; p.dept = p.builtin ? 'IT Support' : (role === 'it' ? 'IT Assistant' : POSITIONS[role]); }
  const now = Date.now();
  if (!p) {
    s.empSeq = (s.empSeq || 0) + 1;
    p = { id: 'ELR-' + String(s.empSeq).padStart(4, '0'), name: clean, role, dept: role === 'it' ? ((realHolder(s, 'it') || clean.includes('@')) ? 'IT Assistant' : 'IT Support') : POSITIONS[role], joined: now, last: now, on: true, _u: now };
    s.staff.push(p);
    if (role === 'it' && !s.staff.some(x => x.builtin) && realHolder(s, 'it') === p) p.builtin = true; // the one and only IT Support
    if (role === 'admin' && s.adminReserved && s.adminReserved.toLowerCase() === clean.toLowerCase()) delete s.adminReserved;
    s.log = [{ t: now, by: clean, uid: p.id, role, text: 'joined the system as ' + POSITIONS[role] + ' (' + p.id + ')' }].concat(s.log || []);
    fs.appendFileSync(ACTIVITY, JSON.stringify(s.log[0]) + '\n');
  } else { p.last = now; p._u = now; if (p.builtin) p.forceLogin = false; } // the owner is never held at the password gate
  s.rev = (s.rev || 0) + 1;
  commit(s);
  const trust = bindDevice(p, devKey, s);
  const h = new Date(now).getHours();
  if (h < 6 || h >= 21) office.secEvent(p.name + ' (' + p.dept + ') signed in at ' + new Date(now).toTimeString().slice(0, 5) + ', outside working hours.');
  const other = s.staff.filter(x => x.id !== p.id && x.name.toLowerCase() === clean.toLowerCase());
  if (other.length && p.joined === now) office.secEvent('“' + p.name + '” signed in as ' + p.dept + ' but already exists as ' + other.map(x => x.dept).join(', ') + '. Check this is the same person.');
  return Object.assign({}, p, { device: trust, ep: s.rehubEp || 0 });
}

// ---- devices: each computer/phone/iPad carries its own random key. A person's account
// can only be used for protected rooms (Urgent hiring) from a device that is trusted for
// them. A new device for someone who already has one waits for Admin's approval, and
// both the attempt and the approval are recorded — nobody can quietly use another's account.
const DEV_FILE = path.join(DATA_DIR, 'trusted-devices.json'); // (devices.json is the attendance phones' file)
const devs = () => { try { return JSON.parse(fs.readFileSync(DEV_FILE, 'utf8')); } catch (e) { return {}; } };
const saveDevs = d => { fs.writeFileSync(DEV_FILE + '.tmp', JSON.stringify(d, null, 1)); fs.renameSync(DEV_FILE + '.tmp', DEV_FILE); };
const hashKey = k => crypto.createHash('sha256').update('ejdev:' + k).digest('hex');
function bindDevice(p, key, s) {
  key = String(key || ''); if (!/^[a-f0-9]{32,64}$/.test(key)) return 'none';
  const d = devs(), h = hashKey(key), cur = d[h];
  if (cur && cur.uid === p.id) { cur.last = Date.now(); saveDevs(d); return cur.ok ? 'trusted' : 'waiting'; }
  const mine = Object.values(d).filter(x => x.uid === p.id && x.ok);
  // first device of a person is trusted — except a second "Admin" while a trusted Admin already exists
  const otherAdmin = false; // a second real Admin can no longer exist (see register)
  const ok = !mine.length;
  d[h] = { uid: p.id, ok, t: Date.now(), last: Date.now(), was: cur ? cur.uid : null };
  saveDevs(d);
  if (!ok) office.secEvent(otherAdmin && !mine.length
    ? '“' + p.name + '” signed in as a new Admin. Their device can’t use protected rooms until the existing Admin approves it (Urgent hiring → Access).'
    : p.name + (p.dept ? ' (' + p.dept + ')' : '') + ' signed in on a new device. It can’t use protected rooms until Admin approves it (Urgent hiring → Access).', ['admin', 'it']);
  if (cur && cur.uid !== p.id) office.secEvent('A device that belonged to ' + (((s.staff.find(y => y.id === cur.uid)) || {}).name || cur.uid) + ' was used to sign in as ' + p.name + '.', ['admin', 'it']);
  return ok ? 'trusted' : 'waiting';
}
// ---- personal PIN (boss, Dec 2026: "secured login"): each colleague sets a 6-digit PIN once; every device must be
// unlocked with it each day. Five wrong PINs lock that person for 15 minutes and tell Admin and IT. Only Admin (or the
// IT key) can reset a PIN; the person then sets a new one. The PIN is never stored, only a slow salted hash.
const PIN_FILE = path.join(DATA_DIR, 'pins.json');
const pins = () => { try { return JSON.parse(fs.readFileSync(PIN_FILE, 'utf8')); } catch (e) { return {}; } };
const savePins = v => { fs.writeFileSync(PIN_FILE + '.tmp', JSON.stringify(v)); fs.renameSync(PIN_FILE + '.tmp', PIN_FILE); };
const pinHash = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const kigaliMidnight = () => { const D = 864e5, K = 72e5; return Math.floor((Date.now() + K) / D) * D - K + D; };
function devOf(req) { const k = String(req.headers['x-dev-key'] || ''); if (!k) return null; const all = devs(), h = hashKey(k), d = all[h]; return d && d.ok ? { all, h, d } : null; }
function pinState(req) {
  const x = devOf(req); if (!x) return { need: 'device' };
  const P = pins()[x.d.uid]; if (!P) return { need: 'set' };
  if ((P.lock || 0) > Date.now()) return { need: 'locked', until: P.lock };
  return (x.d.pinUntil || 0) > Date.now() ? { need: 'ok' } : { need: 'enter' };
}
function pinSet(req, b) {
  const x = devOf(req); if (!x) throw Object.assign(new Error('This device isn’t trusted for you yet. Ask Admin to approve it.'), { code: 403 });
  const all = pins(); if (all[x.d.uid]) throw Object.assign(new Error('You already have a PIN. Enter it, or ask Admin to reset it.'), { code: 409 });
  const pin = String(b.pin || ''); if (!/^\d{6}$/.test(pin)) throw new Error('The PIN is 6 numbers.');
  if (/^(\d)\1{5}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) throw new Error('That PIN is too easy to guess. Choose 6 numbers that aren’t a run or all the same.');
  if (pin !== String(b.pin2 || '')) throw new Error('The two PINs are different.');
  const ip = pinGuard(req), other = pinOwner(all, pin);
  if (other && other !== x.d.uid) { pinMiss(ip, 'a PIN already taken'); throw Object.assign(new Error('That PIN is already taken by someone else. Choose another one.'), { code: 409 }); }
  const salt = crypto.randomBytes(16).toString('hex'); all[x.d.uid] = { salt, h: pinHash(pin, salt), ix: pinIdx(pin), t: Date.now(), fails: [] }; savePins(all);
  x.d.pinUntil = kigaliMidnight(); saveDevs(x.all);
  const st = loadState(), p = st && st.staff.find(y => y.id === x.d.uid); appendActivity({ t: Date.now(), by: p ? p.name : x.d.uid, uid: x.d.uid, role: p ? p.role : '', text: 'set their sign-in PIN' });
  return { ok: true };
}
function pinEnter(req, b) {
  const x = devOf(req); if (!x) throw Object.assign(new Error('This device isn’t trusted for you yet. Ask Admin to approve it.'), { code: 403 });
  const all = pins(), P = all[x.d.uid]; if (!P) throw Object.assign(new Error('Set your PIN first.'), { code: 409 });
  if ((P.lock || 0) > Date.now()) throw Object.assign(new Error('Too many wrong PINs. Try again at ' + new Date(P.lock + 72e5).toISOString().slice(11, 16) + ', or ask Admin to reset your PIN.'), { code: 423 });
  const ok = crypto.timingSafeEqual(Buffer.from(pinHash(String(b.pin || ''), P.salt), 'hex'), Buffer.from(P.h, 'hex'));
  const st = loadState(), p = st && st.staff.find(y => y.id === x.d.uid), who = p ? p.name : x.d.uid;
  if (!ok) {
    P.fails = (P.fails || []).filter(t => Date.now() - t < 15 * 6e4).concat(Date.now());
    if (P.fails.length >= 5) { P.lock = Date.now() + 15 * 6e4; P.fails = []; office.secEvent(who + ' entered a wrong PIN 5 times. Their sign-in is locked for 15 minutes.', ['admin', 'it']); }
    savePins(all); throw Object.assign(new Error(P.lock > Date.now() ? 'Too many wrong PINs: locked for 15 minutes. Admin can reset your PIN.' : 'Wrong PIN. ' + (5 - P.fails.length) + ' tries left.'), { code: 401 });
  }
  P.fails = []; delete P.lock; if (!P.ix) P.ix = pinIdx(String(b.pin)); savePins(all); x.d.pinUntil = kigaliMidnight(); x.d.last = Date.now(); saveDevs(x.all);
  return { ok: true };
}
function pinLock(req) { const x = devOf(req); if (x) { delete x.d.pinUntil; saveDevs(x.all); } return { ok: true }; }
function pinReset(req, b) {
  const me = whoFrom(req), it = hasIT(req);
  if (!it && !isRealAdmin(me)) throw Object.assign(new Error('Only Admin or IT Support can reset a PIN.'), { code: 403 });
  const uid = String(b.uid || ''), all = pins(); const st = loadState(), p = st && st.staff.find(y => y.id === uid); if (!p) throw Object.assign(new Error('That person isn’t in the Hub.'), { code: 404 });
  delete all[uid]; savePins(all); const D = devs(); Object.values(D).forEach(d => { if (d.uid === uid) delete d.pinUntil; }); saveDevs(D);
  appendActivity({ t: Date.now(), by: me ? me.name : 'IT key', uid: me ? me.id : '', role: me ? me.role : 'it', text: 'reset the sign-in PIN of ' + p.name });
  office.secEvent('The sign-in PIN of ' + p.name + ' was reset by ' + (me ? me.name : 'the IT key') + '.', ['admin', 'it']);
  return { ok: true };
}
// PIN index: an HMAC of the PIN with a secret kept only on this server, so a PIN can be found (sign in on a new device)
// and two people can never hold the same PIN. Guessing is slowed the same way everywhere: 5 wrong tries per address in
// 15 minutes, then a 15-minute stop and an alert to Admin and IT.
const PIN_SECRET_FILE = path.join(DATA_DIR, 'pin-secret');
const pinSecret = () => { try { return fs.readFileSync(PIN_SECRET_FILE, 'utf8').trim(); } catch (e) { const k = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(PIN_SECRET_FILE, k, { mode: 0o600 }); return k; } };
const pinIdx = pin => crypto.createHmac('sha256', pinSecret()).update('pin:' + pin).digest('hex');
function pinOwner(all, pin) {                                                     // the person holding this PIN, if any
  const ix = pinIdx(pin);
  for (const [uid, P] of Object.entries(all)) if (P.ix === ix) return uid;
  for (const [uid, P] of Object.entries(all)) if (!P.ix && crypto.timingSafeEqual(Buffer.from(pinHash(pin, P.salt), 'hex'), Buffer.from(P.h, 'hex'))) { P.ix = ix; savePins(all); return uid; }
  return null;
}
const pinTries = new Map();
function pinGuard(req) { const ip = realIp(req), t = pinTries.get(ip); if (t && t.lock > Date.now()) throw Object.assign(new Error('Too many wrong tries from this place. Wait 15 minutes.'), { code: 429 }); return ip; }
function pinMiss(ip, what) { const t = pinTries.get(ip) || { n: [], lock: 0 }; t.n = t.n.filter(x => Date.now() - x < 15 * 6e4).concat(Date.now());
  if (t.n.length >= 5) { t.lock = Date.now() + 15 * 6e4; t.n = []; office.secEvent('5 wrong PIN tries (' + what + ') from one place. PIN sign-in from there is stopped for 15 minutes.', ['admin', 'it']); } pinTries.set(ip, t); }
function pinLogin(req, b) {
  const ip = pinGuard(req), pin = String(b.pin || ''), role = String(b.role || '');
  const k = String(req.headers['x-dev-key'] || ''); if (k.length < 16) throw new Error('This browser has no device key. Reload the page.');
  const st = loadState(), all = pins();
  const uid = /^\d{6}$/.test(pin) ? pinOwner(all, pin) : null, p = uid && st && st.staff.find(x => x.id === uid && !x.left);
  if (!p || p.role !== role) { pinMiss(ip, 'sign-in'); throw Object.assign(new Error('The PIN or the position is wrong.'), { code: 401 }); }
  const P = all[uid]; if ((P.lock || 0) > Date.now()) throw Object.assign(new Error('Your sign-in is locked for a few minutes after wrong PINs. Admin can reset your PIN.'), { code: 423 });
  const D = devs(), h = hashKey(k), was = D[h];
  D[h] = { ...(was && was.uid === uid ? was : {}), uid, ok: true, t: (was && was.t) || Date.now(), last: Date.now(), pinUntil: kigaliMidnight(), via: 'pin' }; saveDevs(D);
  appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: 'signed in on ' + (was && was.uid === uid ? 'their device' : 'a new device') + ' with their PIN' });
  if (!(was && was.uid === uid)) { office.secEvent(p.name + ' (' + p.dept + ') signed in on a new device with their PIN.', ['admin', 'it']); office.hubNote('u:' + p.id, '🔐 You signed in on a new device with your PIN. If this wasn’t you, tell Admin now so they reset your PIN.'); }
  pinTries.delete(ip);
  return { id: p.id, name: p.name, role: p.role };
}
const pinStatus = () => { const all = pins(); return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { set: v.t, locked: (v.lock || 0) > Date.now() }])); };
// who is calling, by their device — never by a name they typed
function whoFrom(req) {
  const k = String(req.headers['x-dev-key'] || ''); if (!k) return null;
  const h = hashKey(k), all = devs(), d = all[h];
  const s = loadState(); if (!s) return null;
  const live = id => { const p = (s.staff || []).find(x => x.id === id); return p && !p.left && p.on !== false ? p : null; };
  if (d && d.ok && !d.sus) { const p = live(d.uid); if (p) return p; }
  // The Hub PC is the office itself — it already holds the local keys, so it can never be
  // locked out of itself: if its device binding went stale (the person was removed) or the
  // device is waiting/suspended on this machine, re-bind it to who the screen is signed in as.
  const meId = String(req.headers['x-me-id'] || '');
  if (isLocal(req) && /^[A-Za-z0-9-]{3,24}$/.test(meId)) {
    const p = live(meId);
    if (p && (!d || d.uid !== p.id || !d.ok || d.sus)) {
      all[h] = { uid: p.id, ok: true, t: (d && d.t) || Date.now(), last: Date.now(), via: 'hub-pc' };
      saveDevs(all);
      office.secEvent('This Hub PC re-bound its device to ' + p.name + ' (' + p.id + ').', ['admin', 'it']);
      return p;
    }
  }
  if (!d || !d.ok || d.sus) return null;
  return live(d.uid);
}
const isRealAdmin = p => !!p && p.role === 'admin' && !p.name.includes('@');
function deviceList(admin, it) {
  if (!it && !isRealAdmin(admin)) throw Object.assign(new Error('Only Admin or IT Support can do this.'), { code: 403 });
  const s = loadState() || blankState(), d = devs();
  return Object.entries(d).map(([h, x]) => ({ id: h.slice(0, 16), ok: x.ok, t: x.t, last: x.last, person: (s.staff.find(y => y.id === x.uid) || { name: x.uid }) })).map(x => ({ id: x.id, ok: x.ok, t: x.t, last: x.last, uid: x.person.id, name: x.person.name, dept: x.person.dept })).sort((a, b) => a.ok - b.ok || b.t - a.t);
}
function approveDevice(admin, id, ok, it) {
  deviceList(admin, it);
  const d = devs(), h = Object.keys(d).find(k => k.slice(0, 16) === String(id)); if (!h) throw new Error('That device isn’t in the list.');
  const s = loadState(), who = (s.staff.find(y => y.id === d[h].uid) || { name: d[h].uid });
  if (ok) d[h].ok = true; else delete d[h];
  saveDevs(d);
  const by = isRealAdmin(admin) ? admin : { name: (admin && admin.name) || 'IT Support', id: (admin && admin.id) || '', role: 'it' };
  appendActivity({ t: Date.now(), by: by.name, uid: by.id, role: by.role, text: (ok ? 'approved a new device for ' : 'removed a device of ') + who.name });
  office.secEvent(by.name + (ok ? ' approved a new device for ' : ' removed a device of ') + who.name + '.', ['admin', 'it']);
  return { ok: true };
}
function activity() {
  try { return fs.readFileSync(ACTIVITY, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); }
  catch (e) { return []; }
}
function appendActivity(a) { fs.appendFileSync(ACTIVITY, JSON.stringify(a) + '\n'); }

// ---- Rehub: start fresh sign-ins. Every account except the person who runs it is removed;
// every job, client, CV, vacancy and record stays. Done openly: written to the log, removed
// accounts kept for 30 days (and can be brought back), Admin's place kept for the same person.
const REHUB_DIR = path.join(DATA_DIR, 'rehub');
const REHUB_KEEP = 30 * 864e5;
function rehubPurge() { try { for (const f of fs.readdirSync(REHUB_DIR)) { const m = /^rehub-(\d+)\.json$/.exec(f); if (m && Date.now() - +m[1] > REHUB_KEEP) fs.unlinkSync(path.join(REHUB_DIR, f)); } } catch (e) {} }
function rehubArchives() {
  rehubPurge();
  try { return fs.readdirSync(REHUB_DIR).filter(f => /^rehub-\d+\.json$/.test(f)).map(f => { try { return JSON.parse(fs.readFileSync(path.join(REHUB_DIR, f), 'utf8')); } catch (e) { return null; } }).filter(Boolean).sort((a, b) => b.t - a.t); } catch (e) { return []; }
}
function rehubWho(req) {
  const me = whoFrom(req);
  if (!me || me.name.includes('@') || me.role !== 'it') throw Object.assign(new Error('Only the real IT Support, on their own trusted device, can use Rehub.'), { status: 403 });
  return me;
}
function rehubView(me) {
  const s = loadState() || blankState();
  return { me: { id: me.id, name: me.name, dept: me.dept }, others: s.staff.filter(x => x.id !== me.id).map(x => ({ name: x.name, dept: x.dept })), adminReserved: s.adminReserved || null,
    past: rehubArchives().map(a => ({ t: a.t, by: a.by, until: a.t + REHUB_KEEP, people: a.staff.map(x => ({ id: x.id, name: x.name, dept: x.dept, back: s.staff.some(y => y.id === x.id) })) })) };
}
function rehubRun(me, b) {
  if (String((b && b.confirm) || '').trim().toUpperCase() !== 'START FRESH') throw new Error('Type START FRESH to confirm.');
  const s = loadState() || blankState(), now = Date.now();
  const gone = s.staff.filter(x => x.id !== me.id);
  if (!gone.length) throw new Error('You are already the only account. There is nothing to reset.');
  const d = devs(), goneDevs = {};
  for (const [h, x] of Object.entries(d)) if (x.uid !== me.id) { goneDevs[h] = x; delete d[h]; }
  const oldAdmin = realHolder(s, 'admin');
  fs.mkdirSync(REHUB_DIR, { recursive: true });
  fs.writeFileSync(path.join(REHUB_DIR, 'rehub-' + now + '.json'), JSON.stringify({ t: now, by: me.name, byId: me.id, staff: gone, devices: goneDevs }));
  saveDevs(d);
  s.staff = s.staff.filter(x => x.id === me.id);
  s.rehubEp = (s.rehubEp || 0) + 1;
  if (oldAdmin) s.adminReserved = oldAdmin.name;
  const text = 'started fresh sign-ins (Rehub): ' + gone.length + ' account' + (gone.length === 1 ? '' : 's') + ' removed, every job, client, CV and record kept. The removed accounts are kept for 30 days and can be brought back.';
  s.log = [{ t: now, by: me.name, uid: me.id, role: me.role, text }].concat(s.log || []);
  appendActivity(s.log[0]);
  s.rev = (s.rev || 0) + 1;
  commit(s);
  office.secEvent(me.name + ' (' + me.dept + ') ' + text, ['admin', 'it']);
  return { ok: true, removed: gone.length, ep: s.rehubEp };
}
function rehubRestore(me, id) {
  const s = loadState() || blankState();
  const a = rehubArchives().find(x => x.staff.some(y => y.id === id));
  if (!a) throw new Error('That account isn’t in the Rehub archive (it may be older than 30 days).');
  if (s.staff.some(y => y.id === id)) throw new Error('That account is already back.');
  const p = a.staff.find(y => y.id === id);
  if ((p.role === 'admin' || p.role === 'it') && !p.name.includes('@') && realHolder(s, p.role)) throw new Error(POSITIONS[p.role] + ' already belongs to ' + realHolder(s, p.role).name + '.');
  s.staff.push(Object.assign({}, p, { _u: Date.now() }));
  if (p.role === 'admin' && s.adminReserved && s.adminReserved.toLowerCase() === p.name.toLowerCase()) delete s.adminReserved;
  const text = 'brought back the account of ' + p.name + ' (' + p.dept + ', ' + p.id + ') from the Rehub archive';
  s.log = [{ t: Date.now(), by: me.name, uid: me.id, role: me.role, text }].concat(s.log || []);
  appendActivity(s.log[0]);
  s.rev = (s.rev || 0) + 1;
  commit(s);
  office.secEvent(me.name + ' ' + text + '. They sign in again with the same name and position.', ['admin', 'it']);
  return { ok: true };
}
setInterval(rehubPurge, 6 * 3600e3).unref();
const office = require('./office.js')({ DATA_DIR, loadState, commit: s => commit(s), broadcast: o => broadcast(o), activity, appendActivity, ai, PORT, ipOf: realIp, extraFor: (p, w) => [...vflow.dailyTasks(p.id, p.name, w.from, w.to), ...(typeof tasking !== 'undefined' ? tasking.reportFor(p.id, w.from, w.to) : [])], dailyText: l => { const v = l.filter(x => !x.__tk), k = l.filter(x => x.__tk); return [v.length ? vflow.dailyText(v) : '', k.length ? tasking.reportText(k) : ''].filter(Boolean).join('\n'); } });
const vflow = require('./vflow.js')({ DATA_DIR, urgent: { rights: () => ({}) }, staffOf: () => (loadState().staff || []).filter(x => !x.left), stateOf: () => loadState() || {}, appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), note: (r, t) => office.hubNote(r, t) });
const urgent = require('./urgent.js')({ DATA_DIR, loadState, broadcast: o => broadcast(o), appendActivity, secEvent: (t, w) => office.secEvent(t, w), vflow });
vflow.setUrgentHook(urgent);
urgent.setPowerHook(p => vflow.powers(p));
const photos = require('./photos.js')({ DATA_DIR, urgent, appendActivity: a => appendActivity({ t: a.t, by: a.who, text: a.what }) });
const courses = require('./courses.js')({ DATA_DIR, urgent, appendActivity: a => appendActivity(a), broadcast });
setTimeout(() => { try { photos.autoRefresh(); } catch (e) { console.error('photo refresh:', e.message); } }, 60e3);
const inquiries = require('./inquiries.js')({ DATA_DIR, broadcast: o => broadcast(o), appendActivity: a => appendActivity(a), urgent });
const cvs = require('./cvs.js')({ DATA_DIR, urgent, appendActivity: a => appendActivity(a) });
const appsCycle = require('./apps.js')({ DATA_DIR, urgent, rightsOf: p => vflow.rights(p), appendActivity: a => appendActivity(a), broadcast: o => broadcast(o) });
const catphotos = require('./catphotos.js')({ DATA_DIR, urgent, appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), groups: () => photos.groups(), fallback: () => photos.fallback(), setCombine: f => photos.setCombine(f) });
const tasking = require('./tasking.js')({ DATA_DIR, staffOf: () => (loadState().staff || []).filter(x => !x.left), appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), note: (r, t) => office.hubNote(r, t) });
const appStatus = require('./status.js')({ DATA_DIR, urgent, sendSms: (to, t) => inquiries.sendSms(to, t), smsReady: () => inquiries.smsView().ready, appendActivity: a => appendActivity(a) });
const smart = require('./match.js')({ DATA_DIR, rightsOf: p => vflow.rights(p) });
const members = require('./members.js')({ DATA_DIR, urgent, rightsOf: p => vflow.rights(p), appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), readState: () => loadState() });
const cvpays = require('./cvpays.js')({ DATA_DIR, urgent, loadState: () => loadState(), appendActivity: a => appendActivity(a), broadcast: o => broadcast(o) });
const subs = require('./subs.js')({ DATA_DIR, urgent, appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), smsLast: () => appStatus.smsLast() });
const clients = require('./clients.js')({ DATA_DIR, subsMoney: m => subs.monthMoney(m), rightsOf: p => vflow.rights(p), appendActivity: a => appendActivity(a), broadcast: o => broadcast(o) });
const reminders = require('./reminders.js')({ DATA_DIR, urgent, inquiries, appendActivity: a => appendActivity(a), broadcast: o => broadcast(o) });
const webjobs = require('./webjobs.js')({ DATA_DIR, appendActivity: a => appendActivity(a), broadcast: o => broadcast(o), need: (p, w) => urgent.need(p, w) });
const staffpage = require('./staffpage.js')({ loadState, commit, appendActivity, secEvent: (t, w) => office.secEvent(t, w), devs, saveDevs, hashKey, realIp, hasOffice, isLocal, OFFICE_KEY, POSITIONS, realHolder, isRealAdmin, whoFrom, sendTo });
setTimeout(() => { try { staffpage.resetOwner(); staffpage.sweep(); } catch (e) { console.error('Staff sweep:', e.message); } }, 0); // after the whole server has loaded

// ---- sign-in anomaly alerts ----
const fails = new Map();
function wrongPasscode(req, what) {
  const ip = realIp(req), now = Date.now();
  const list = (fails.get(ip) || []).filter(t => now - t < 15 * 6e4); list.push(now); fails.set(ip, list);
  if (list.length === 5 || list.length === LOCK_AFTER) office.secEvent(list.length + ' wrong ' + (what || 'office-passcode') + ' attempts in 15 minutes from ' + ip + (list.length >= LOCK_AFTER ? ' — that address is now blocked for 15 minutes.' : '.'));
}
// After too many wrong keys from one address, that address is blocked for 15 minutes (guessing is pointless).
const LOCK_AFTER = 10;
const isLocked = req => (fails.get(realIp(req)) || []).filter(t => Date.now() - t < 15 * 6e4).length >= LOCK_AFTER;
setInterval(() => { const now = Date.now(); for (const [k, v] of fails) if (!v.some(t => now - t < 15 * 6e4)) fails.delete(k); }, 10 * 6e4).unref();

// ---- UI versions (live updates) -------------------------------------------------
// A deployed update is used only while it is newer than the screens that came with this engine:
// when the engine itself is updated (new installer, or the cloud's automatic update), its newer screens win.
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };
// Each screens file carries its version (<meta name="hub-ui">). Screens older than the ones that came with
// this engine never win, so a late or cached copy from the update address cannot roll the Hub back.
const uiStamp = html => { const m = /<meta name="hub-ui" content="(\d+)\.(\d+)\.(\d+)"/.exec(html || ''); return m ? (+m[1]) * 1e6 + (+m[2]) * 1e3 + (+m[3]) : 0; };
const stampOf = f => { try { return uiStamp(fs.readFileSync(f, 'utf8').slice(0, 40000)); } catch (e) { return 0; } };
const activeUiDir = () => { const lf = path.join(LIVE_UI, 'index.html'), bf = path.join(BUNDLED_UI, 'index.html'), l = mtime(lf); if (!l) return BUNDLED_UI;
  const ls = stampOf(lf), bs = stampOf(bf); if (ls !== bs) return ls > bs ? LIVE_UI : BUNDLED_UI; return l >= mtime(bf) ? LIVE_UI : BUNDLED_UI; };
const hashOf = buf => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
const activeHtml = () => fs.readFileSync(path.join(activeUiDir(), 'index.html'), 'utf8');
function uiVersion() { try { return hashOf(fs.readFileSync(path.join(activeUiDir(), 'index.html'))); } catch (e) { return 'none'; } }
function uiInfo() {
  let at = null; try { at = fs.statSync(path.join(activeUiDir(), 'index.html')).mtimeMs; } catch (e) {}
  let engine = ''; try { engine = require('./package.json').version; } catch (e) {}
  return { v: uiVersion(), source: activeUiDir() === LIVE_UI ? 'deployed' : 'built-in', at, canRollback: fs.existsSync(path.join(PREV_UI, 'index.html')), engine };
}
function goLive(html) {
  const live = path.join(LIVE_UI, 'index.html');
  fs.copyFileSync(path.join(activeUiDir(), 'index.html'), path.join(PREV_UI, 'index.html'));
  fs.writeFileSync(live + '.tmp', html); fs.renameSync(live + '.tmp', live);
  const info = uiInfo();
  broadcast({ type: 'ui', v: info.v });
  return info;
}
function readJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJSON(f, v) { fs.writeFileSync(f, JSON.stringify(v, null, 2)); }

// ---- automatic updates from an online source (e.g. a GitHub file) ------------------
async function checkSource(manual) {
  const cfg = readJSON(SRC_CFG, {});
  if (!cfg.url) return { ok: false, msg: 'No update address set.' };
  try {
    const r = await fetch(cfg.url, { cache: 'no-store', headers: cfg.token ? { Authorization: 'token ' + cfg.token } : {} });
    if (!r.ok) throw new Error('the address answered ' + r.status);
    const html = await r.text();
    ai.checkPage(html);
    const v = hashOf(Buffer.from(html));
    cfg.lastCheck = Date.now(); cfg.lastError = null;
    if (v === uiVersion()) { writeJSON(SRC_CFG, cfg); return { ok: true, msg: 'Already up to date (' + v + ').' }; }
    if (uiStamp(html) < stampOf(path.join(BUNDLED_UI, 'index.html'))) { writeJSON(SRC_CFG, cfg); return { ok: true, msg: 'The update address has older screens than this Hub, so they were not used.' }; }
    if (cfg.auto !== false) {
      const info = goLive(html); cfg.lastApplied = { v, t: Date.now() }; writeJSON(SRC_CFG, cfg);
      return { ok: true, msg: 'New version ' + info.v + ' applied for everyone.' };
    }
    fs.writeFileSync(path.join(PREVIEW_UI, 'index.html'), html);
    writeJSON(path.join(PREVIEW_UI, 'meta.json'), { from: 'source', summary: 'A new version arrived from the update address.', t: Date.now() });
    writeJSON(SRC_CFG, cfg);
    return { ok: true, msg: 'New version ' + v + ' is waiting for approval in THE HUB UPDATE.' };
  } catch (e) {
    cfg.lastCheck = Date.now(); cfg.lastError = e.message; writeJSON(SRC_CFG, cfg);
    return { ok: false, msg: 'Update check failed: ' + e.message };
  }
}
setInterval(() => checkSource(false).catch(() => {}), 5 * 60 * 1000);
setTimeout(() => checkSource(false).catch(() => {}), 20000);

// ---- small helpers ----------------------------------------------------------------
function broadcast(obj) { const m = JSON.stringify(obj); wss.clients.forEach(c => { if (c.readyState === 1 && c.authed) c.send(m); }); }
function sendTo(uid, obj) { let n = 0; const m = JSON.stringify(obj); wss.clients.forEach(c => { if (c.readyState === 1 && c.authed && c.uid === uid) { try { c.send(m); n++; } catch (e) {} } }); return n; }
function readBody(req, limit, cb) {
  const chunks = []; let size = 0, dead = false;
  req.on('data', c => { size += c.length; if (size > limit) { dead = true; req.destroy(); } else chunks.push(c); });
  req.on('end', () => { if (!dead) cb(Buffer.concat(chunks)); });
}
const send = (res, code, body, type) => {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
  if (ACCESS_ON && res.req && String(res.req.url || '').startsWith('/api/')) {
    try { fs.appendFileSync(accFile(), new Date().toISOString() + ' ' + (res.req.socket && res.req.socket.remoteAddress || '') + ' ' + res.req.method + ' ' + res.req.url + ' ' + code + ' ' + (Date.now() - (res.req._t0 || Date.now())) + 'ms\n'); } catch (e) {}
  }
};
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json');
function jsonBody(req, res, limit, fn) {
  readBody(req, limit, async buf => {
    let b; try { b = JSON.parse(buf.toString('utf8') || '{}'); } catch (e) { return json(res, 400, { error: 'Bad request.' }); }
    try { json(res, 200, await fn(b)); }
    catch (e) { json(res, 400, { error: e && e.message ? e.message : 'Something went wrong.' }); }
  });
}
function snapshot(s) {
  s = s || blankState();
  const online = onlineIds();
  return {
    time: new Date().toString(), staffTotal: s.staff.length, onlineNow: s.staff.filter(p => online.has(p.id)).map(p => p.name + ' (' + p.dept + ')'),
    openTickets: s.tickets.filter(t => t.st !== 'resolved').length, callsWaiting: s.calls.filter(c => c.st === 'queued').length,
    visitorsOnSite: s.visitors.filter(v => v.st === 'in').length, candidates: s.cands.length,
    walkInsToday: s.cands.filter(c => c.src === 'walk-in' && new Date(c.t).toDateString() === new Date().toDateString()).length,
    pendingLeave: s.leaves.filter(l => l.st === 'pending').length, interviewsScheduled: s.ints.filter(i => i.st === 'scheduled').length
  };
}

// ---- HTTP ---------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.yml': 'text/yaml', '.exe': 'application/octet-stream', '.blockmap': 'application/octet-stream', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

const server = http.createServer((req, res) => {
  try { route(req, res); } catch (e) {
    // A thrown validation (or any sync bug) must still answer the client —
    // otherwise the request hangs forever and the UI spins on "Loading…".
    if (e && e.code === 'BAD_INPUT') return json(res, 400, { error: e.message });
    unexpectedErrors++;
    console.error('Hub kept running after an unexpected error:', (e && e.stack) || e);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong.' });
  }
});
function route(req, res) {
  req._t0 = Date.now();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const post = req.method === 'POST';

  // moved to the cloud: this old Hub only points everyone to the new address
  const mv = movedTo();
  if (mv) {
    if (p === '/api/where') return json(res, 200, { movedTo: mv });
    if (p.startsWith('/api/') || p.startsWith('/updates')) return json(res, 410, { error: 'The Hub has moved to ' + mv, movedTo: mv });
    if (p === '/checkin' || p === '/link') {
      // phones keep their link: hand the phone's saved token over to the new address
      const ck = (String(req.headers.cookie || '').match(/(?:^|;\s*)ejd=([A-Za-z0-9_-]+)/) || [])[1] || '';
      return send(res, 200, `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Elitejobs Hub moved</title><p style="font-family:sans-serif;padding:24px">Opening the new Hub…</p><script>var t='';try{t=localStorage.getItem('ej-dev')||''}catch(e){}if(!t){var m=document.cookie.match(/(?:^|;\\s*)ejdev=([A-Za-z0-9_-]+)/);if(m)t=m[1]}if(!t)t=${JSON.stringify(ck)};location.replace(${JSON.stringify(mv + p + url.search)}+(t?'#carry='+t:''))</script>`, MIME['.html']);
    }
    res.writeHead(302, { Location: mv + p + url.search }); return res.end();
  }
  if (p === '/api/where') return json(res, 200, { movedTo: null, cloud: CLOUD });
  if (p.startsWith('/api/') && p !== '/api/staff/owner-resume' && p !== '/api/staff/owner-recover' && !hasOffice(req) && isLocked(req)) return send(res, 429, 'Too many wrong passcodes from this address. Wait 15 minutes.');
  if (p.startsWith('/api/') && !isLocal(req)) {
    const dk = req.headers['x-dev-key'];
    const rk = dk ? 'k:' + crypto.createHash('sha256').update(String(dk)).digest('hex').slice(0, 24) : 'ip:' + realIp(req);
    const rl = LIMIT.check(rk);
    if (!rl.ok) return json(res, 429, { error: 'Too many requests from this device. Wait a minute.', retryAfter: rl.retryAfter });
  }
  if (req.headers['x-it-key'] && !hasIT(req)) wrongPasscode(req, 'IT-key');
  if (p === '/api/check-key') { if (!hasOffice(req)) wrongPasscode(req); return send(res, hasOffice(req) ? 204 : 401, ''); }
  if (p === '/api/check-it-key') return send(res, hasIT(req) ? 204 : 401, '');
  if (p === '/api/it/health') {
    if (!hasIT(req)) return send(res, 401, '');
    const s = loadState() || {};
    return json(res, 200, { ok: true, now: Date.now(), uptime: Math.round(process.uptime()), schema: s.schema || 0, unexpectedErrors, backupAgeMs: lastBackupMs ? Date.now() - lastBackupMs : null, cloud: CLOUD });
  }
  // ---- one-time move from the office PC into this (empty) cloud Hub ----
  if (p === '/api/restore' && post) return migrate.receive(req, res, realIp(req));
  if (p === '/api/restore' && !post) return json(res, 200, migrate.ready());
  // The Hub PC itself never has to type keys: requests from this same machine get them.
  if (p === '/api/local-keys') return isLocal(req) ? json(res, 200, { office: OFFICE_KEY, it: IT_KEY }) : send(res, 403, '');
  if (p === '/api/ui-version') return json(res, 200, uiInfo());

  // ---- phones: attendance check-in (the linked phone is the credential, not the passcode) ----
  if (p === '/checkin' || p === '/link') return fs.readFile(path.join(BUNDLED_UI, 'checkin.html'), (e, d) => e ? send(res, 404, 'missing') : send(res, 200, d, MIME['.html']));
  // The phone's link is also kept in a cookie set by the Hub itself, so it survives
  // iPhone/Android browsers clearing page storage. Name differs from the page's own cookie.
  const devCookie = () => (String(req.headers.cookie || '').match(/(?:^|;\s*)ejd=([A-Za-z0-9_-]+)/) || [])[1] || '';
  const setDev = t => res.setHeader('Set-Cookie', 'ejd=' + t + '; Max-Age=' + (t ? 315360000 : 0) + '; Path=/; HttpOnly; SameSite=Lax');
  if (p === '/api/att/link' && post) return jsonBody(req, res, 1e4, b => { const r = office.link(String(b.code || ''), req.headers['user-agent']); setDev(r.token); return r; });
  if (p === '/api/att/title' && post) return jsonBody(req, res, 1e4, b => office.setTitle(String(b.dev || devCookie()), b.title ? V.str(b.title, { max: 120, label: 'A title' }) : ''));
  if (p === '/api/att/whoami' && post) return jsonBody(req, res, 1e4, b => ({ me: office.whoami(String(b.dev || devCookie())) }));
  if (p === '/api/att/scan' && post) return readBody(req, 1e4, buf => {
    let b; try { b = JSON.parse(buf.toString('utf8')); } catch (e) { return json(res, 400, { error: 'Bad request.' }); }
    if (!b.dev) b.dev = devCookie();
    try { json(res, 200, office.scan(b, req)); } catch (e) { if (e.code === 'NOT_LINKED' && devCookie()) setDev(''); json(res, 400, { error: e.message, code: e.code || null }); }
  });

  // everything below needs the office passcode
  if (p.startsWith('/api/') && !hasOffice(req) && !(p.startsWith('/api/deploy') || p === '/api/rollback' || p === '/api/upload-app' || p === '/api/staff/owner-recover' || p === '/api/staff/owner-resume')) { wrongPasscode(req); return send(res, 401, 'wrong passcode'); }

  // ---- attendance (staff + Admin) ----
  if (p === '/api/att/linkcode' && post) return jsonBody(req, res, 1e4, async b => { const l = office.makeLink(b.uid ? V.id(b.uid, 'person') : ''); return Object.assign(l, { svg: await office.svg(l.url) }); });
  if (p === '/api/att/mine') return json(res, 200, office.mine(url.searchParams.get('uid') || ''));
  if (p === '/api/att/unlink' && post) return jsonBody(req, res, 1e4, b => office.unlink(b.uid ? V.id(b.uid, 'person') : ''));
  if (p === '/api/att/day') return json(res, 200, office.dayView(V.day(url.searchParams.get('day') || '')));
  if (p === '/api/att/qr') return office.svg(office.wallUrl()).then(svg => json(res, 200, { svg, url: office.wallUrl(), settings: office.cfg() })).catch(e => json(res, 400, { error: e.message }));
  if (p === '/api/att/poster') return office.poster().then(html => json(res, 200, { name: 'Elitejobs attendance QR poster.html', html })).catch(e => json(res, 400, { error: e.message }));
  if (p === '/api/att/settings' && post) return jsonBody(req, res, 1e4, b => office.setCfg(b, req));
  if (p === '/api/att/rotate' && post) return jsonBody(req, res, 1e4, () => { const c = office.rotate(); office.secEvent('The attendance QR code was replaced. Print and put up the new one.', ['admin', 'it']); return c; });
  // ---- reports ----
  if (p === '/api/myreport' && post) return jsonBody(req, res, 1e4, b => office.makeReport(b.uid ? V.id(b.uid, 'person') : '', V.oneOf(String(b.period || 'daily'), ['daily', 'weekly', 'monthly', 'annual'], 'period'), V.oneOf(String(b.style || 'aurora'), ['aurora', 'paper', 'graphite'], 'style')));
  if (p === '/api/myreports') return json(res, 200, office.myReports(url.searchParams.get('uid') || ''));
  if (p === '/api/admin/overview') return json(res, 200, office.overview(V.oneOf(url.searchParams.get('period') || 'daily', ['daily', 'weekly', 'monthly', 'annual'], 'period'), V.day(url.searchParams.get('date') || '')));
  if (p === '/api/admin/report') return json(res, 200, office.getReport(url.searchParams.get('id') ? V.id(url.searchParams.get('id'), 'report') : ''));
  if (p === '/api/admin/download') { try { return json(res, 200, office.docFor(V.oneOf(url.searchParams.get('scope') || 'all', ['all', 'user', 'position'], 'scope'), { uid: url.searchParams.get('uid') ? V.id(url.searchParams.get('uid'), 'person') : '', role: url.searchParams.get('role') ? V.oneOf(url.searchParams.get('role'), Object.keys(POSITIONS), 'position') : '', period: V.oneOf(url.searchParams.get('period') || 'daily', ['daily', 'weekly', 'monthly', 'annual'], 'period'), date: V.day(url.searchParams.get('date') || '') })); } catch (e) { return json(res, 400, { error: e.message }); } }
  if (p === '/api/ai/interview' && post) return jsonBody(req, res, 2e4, b => ai.interviewReview(b));

  if (p === '/api/state' && req.method === 'GET') return json(res, 200, loadState() || {});
  if (p === '/api/state' && req.method === 'PUT') {
    return readBody(req, 20e6, buf => {
      let inc; try { inc = JSON.parse(buf.toString('utf8')); } catch (e) { return send(res, 400, 'bad json'); }
      commit(mergeState(loadState(), inc, hasIT(req)));
      send(res, 204, '');
    });
  }
  if (p === '/api/register' && post) return readBody(req, 1e5, buf => {
    let b; try { b = JSON.parse(buf.toString('utf8') || '{}'); } catch (e) { return json(res, 400, { error: 'Bad request.' }); }
    try { json(res, 200, register(b.name, b.role, b.dev, b.ep, b.fresh === true)); } catch (e) { json(res, e.code === 'ROLE_TAKEN' || e.code === 'REHUB' ? 409 : 400, { error: e.message, code: e.code || null }); }
  });

  if (p.startsWith('/api/pin/')) {
    // The personal PIN system was replaced by email + password (Staff page).
    if (p === '/api/pin/state') return json(res, 200, { need: 'ok' });
    if (p === '/api/pin/lock' && post) return json(res, 200, { ok: true });
    return json(res, 410, { error: 'PIN sign-in has been replaced by email and password.' });
  }
  // ---- regular jobs on the website (identity = trusted device; permission = Admin's Publish grant) ----
  if (p.startsWith('/api/webjobs')) {
    const me = whoFrom(req);
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    if (p === '/api/webjobs' && !post) return run(() => webjobs.list(me));
    // opening jobs are built into the website's code; the Hub only publishes urgent jobs
    if ((p === '/api/webjobs/save' || p === '/api/webjobs/close') && post) return json(res, 410, { error: 'Opening jobs are built into the website now. Publish urgent jobs from Urgent hiring.' });
    return send(res, 404, '');
  }

  // ---- Reminders that chase for you (identity = trusted device; each list shows only what that person may see) ----
  if (p === '/api/reminders' || p === '/api/reminders/act') {
    const me = whoFrom(req);
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    if (p === '/api/reminders' && !post) return run(() => reminders.build(me));
    if (p === '/api/reminders/act' && post) return readBody(req, 1e4, buf => run(() => reminders.act(me, JSON.parse(buf.toString() || '{}'))));
    return send(res, 405, '');
  }

  // ---- Open jobs inquiry (website "Message us" → rooms → SMS reply). Identity = trusted device; rooms = Admin's grant per position ----
  if (p.startsWith('/api/inq/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = fn => readBody(req, 1e4, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    const smsWho = () => { if (hasIT(req)) return { name: 'IT', role: 'it' }; if (me && inquiries.isAdmin(me)) return me; throw Object.assign(new Error('Only Admin or IT can change the SMS settings.'), { code: 403 }); };
    if (p === '/api/inq/me') return run(() => inquiries.me(me));
    if (p === '/api/inq/room') return run(() => inquiries.room(me, q.get('r') || ''));
    if (p === '/api/inq/reply' && post) return body(b => inquiries.reply(me, b));
    if (p === '/api/inq/done') return run(() => inquiries.done(me, q.get('r') || ''));
    if (p === '/api/inq/file') { try { const f = inquiries.file(me, q.get('id') || '', q.get('k') || ''); return fs.readFile(f.path, (e, d) => e ? send(res, 404, '') : (res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'private, no-store', 'Content-Disposition': (f.type.startsWith('image/') ? 'inline' : 'inline') + '; filename="' + String(f.name).replace(/[^\w.\- ]/g, '_') + '"', 'X-Content-Type-Options': 'nosniff' }), res.end(d))); } catch (e) { return json(res, e.code || 400, { error: e.message }); } }
    if (p === '/api/inq/exported' && post) return body(b => inquiries.exported(me, b));
    if (p === '/api/inq/called' && post) return body(b => inquiries.called(me, b));
    if (p === '/api/inq/grants' && !post) return run(() => inquiries.grantsView(me));
    if (p === '/api/inq/grants' && post) return body(b => inquiries.setGrants(me, b));
    if (p === '/api/inq/sms' && !post) return run(() => { smsWho(); return inquiries.smsView(); });
    if (p === '/api/inq/sms' && post) return body(b => inquiries.setSms(smsWho(), b));
    if (p === '/api/inq/sms/test' && post) return body(b => inquiries.testSms(smsWho(), b.to));
    if (p === '/api/inq/sync' && post) return run(async () => { if (!me) throw Object.assign(new Error('Sign in first.'), { code: 401 }); await inquiries.sync(); return { ok: true }; });
    return send(res, 404, '');
  }

  if (p === '/api/smatch') { const me = whoFrom(req); if (!me) return json(res, 401, { error: 'Sign in first.' }); try { return json(res, 200, smart.suggest(me, { vac: url.searchParams.get('vac') || '', title: url.searchParams.get('title') || '' })); } catch (e) { return json(res, e.code || 400, { error: e.message }); } }
  // ---- Job seeker subscriptions (the application limit). Desk = Admin, Front Desk, Reception; settings + plans = Admin ----
  if (p.startsWith('/api/members/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/members/me') return run(() => ({ may: members.may(me) }));
    if (p === '/api/members/view') return run(() => members.view(me, { q: q.get('q') || '' }));
    if (p === '/api/members/cv') return run(() => members.cv(me, q.get('id') || ''));
    return json(res, 404, { error: 'Not found' });
  }
  // ---- CV payments: Admin, and the people Admin gives the room ----
  if (p.startsWith('/api/cvpays/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = fn => readBody(req, 2e4, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/cvpays/me') return run(() => ({ may: cvpays.may(me), admin: me.role === 'admin' && !String(me.name).includes('@') }));
    if (p === '/api/cvpays/view') return run(() => cvpays.view(me));
    if (p === '/api/cvpays/grants') return run(() => cvpays.grants(me));
    if (req.method === 'POST' && p === '/api/cvpays/check') return body(b => cvpays.check(me, b.id));
    if (req.method === 'POST' && p === '/api/cvpays/grant') return body(b => cvpays.setGrant(me, b));
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/subs/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = fn => readBody(req, 2e4, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/subs/me') return run(() => ({ desk: subs.desk(me) }));
    if (p === '/api/subs/view') return run(() => subs.view(me, { q: q.get('q') || '' }));
    if (!post) return send(res, 404, '');
    if (p === '/api/subs/settings') return body(b => subs.settings(me, b));
    if (p === '/api/subs/plan') return body(b => subs.plan(me, b));
    if (p === '/api/subs/start') return body(b => subs.start(me, b));
    if (p === '/api/subs/stop') return body(b => subs.stop(me, b));
    if (p === '/api/subs/reset-code') return body(b => subs.resetCode(me, b));
    return send(res, 404, '');
  }

  // ---- Employers (CRM) + the private ledger (real Admin only). Identity = trusted device ----
  if (p.startsWith('/api/crm/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = fn => readBody(req, 5e4, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/crm/me') return run(() => clients.may(me));
    if (p === '/api/crm/list') return run(() => clients.list(me));
    if (p === '/api/crm/one') return run(() => clients.one(me, q.get('id') || ''));
    if (p === '/api/crm/names') return run(() => clients.names(me));
    if (p === '/api/crm/money') return run(() => clients.money(me, { month: q.get('month') || '' }));
    if (p === '/api/crm/ratings') return run(async () => { if (!clients.may(me).crm) throw Object.assign(new Error('Employers belong to Admin, the recruitment manager and HR.'), { code: 403 }); const r = await urgent.remote('/api/hub/ratings'); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'The website didn’t answer.'); return j; });
    if (!post) return send(res, 404, '');
    if (p === '/api/crm/save') return body(b => clients.upsert(me, b));
    if (p === '/api/crm/note') return body(b => clients.note(me, b));
    if (p === '/api/crm/follow') return body(b => clients.follow(me, b));
    if (p === '/api/crm/archive') return body(b => clients.archive(me, b));
    if (p === '/api/crm/charge') return body(b => clients.charge(me, b));
    if (p === '/api/crm/agree') return body(b => clients.agree(me, b));
    if (p === '/api/crm/paid') return body(b => clients.paid(me, b));
    if (p === '/api/crm/uncharge') return body(b => clients.unCharge(me, b));
    return send(res, 404, '');
  }

  // ---- Vacancy flow + Elitejobs database (grants and passkeys by Admin) ----
  // job photos from Pixabay (the key stays on this server; chosen photos are stored on our website)
  if (p === '/api/poster/openjobs') {
    const me = whoFrom(req);
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    // Vacancy poster → Fetch: the website's open jobs, to post one as an urgent job in seconds
    return run(async () => {
      if (!hasIT(req)) urgent.need(me, 'post');
      const site = urgent.siteOf() || 'https://elitejobsrwanda.com';
      if (!global.__oj || Date.now() - global.__oj.t > 5 * 60e3 || /fresh=1/.test(req.url)) {
        const r = await fetch(site + '/openjobs.json', { signal: AbortSignal.timeout(15000), headers: { 'Cache-Control': 'no-cache' } });
        if (!r.ok) throw Object.assign(new Error('The website’s open jobs could not be read (' + r.status + '). Try again in a minute.'), { code: 502 });
        const d = await r.json(), jobs = Array.isArray(d.jobs) ? d.jobs : [];
        // the same photo each job shows on the website (its job or field default photos)
        let fp = {}; try { fp = await (await fetch(site + '/api/fieldpics', { signal: AbortSignal.timeout(15000) })).json() || {}; } catch (e) { /* cards without photos */ }
        for (const j of jobs) { const w = String(j.title || '').toLowerCase().split(/[^a-z]+/).filter(Boolean); const k = w.map(x => 'job:' + x).find(x => fp[x] && fp[x].length); j.pics = ((k && fp[k]) || fp['field:' + j.category] || []).slice(0, 3); j.pic = j.pics[0] || ''; }
        global.__oj = { t: Date.now(), jobs };
      }
      return { jobs: global.__oj.jobs, at: global.__oj.t };
    });
  }
  // Training & courses (the website's Training page): the course list and the registrations collected from the website
  if (p === '/api/courses' || p.startsWith('/api/courses/')) {
    const me = whoFrom(req), it = hasIT(req);
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me && !it) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/courses') return run(() => courses.view(me, it));
    if (p === '/api/courses/save' && post) return body(2e4, b => courses.save(me, b, it));
    if (p === '/api/courses/close' && post) return body(2e3, b => courses.remove(me, String(b.id || ''), it));
    if (p === '/api/courses/regs') return run(() => courses.regView(me, it));
    if (p === '/api/courses/reg' && post) return body(2e3, b => courses.setReg(me, b, it));
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/apps')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/apps') return run(() => appsCycle.view(me, { st: q.get('st') || '', q: q.get('q') || '' }));
    if (p === '/api/apps/status' && post) return body(4e3, b => appsCycle.setStatus(me, b));
    if (p === '/api/apps/result' && post) return body(4e3, b => appsCycle.setResult(me, b));
    if (p === '/api/apps/share' && post) return body(2e3, b => appsCycle.share(me, b));
    if (p === '/api/apps/appeal' && post) return body(4e3, b => appsCycle.answerAppeal(me, b));
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/catphotos')) {
    const me = whoFrom(req);
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/catphotos') return run(() => catphotos.view(me));
    if (p === '/api/catphotos/upload' && post) return body(3e6, b => catphotos.upload(me, b));
    if (p === '/api/catphotos/remove' && post) return body(2e3, b => catphotos.remove(me, b));
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/tk/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/tk/me') return run(() => tasking.me(me));
    if (p === '/api/tk/access') return run(() => tasking.access(me));
    if (p === '/api/tk/grant' && post) return body(2e3, b => tasking.grant(me, b));
    if (p === '/api/tk/create' && post) return body(7e7, b => tasking.create(me, b));
    if (p === '/api/tk/accept' && post) return body(2e3, b => tasking.accept(me, String(b.id || '')));
    if (p === '/api/tk/report' && post) return body(1.2e7, b => tasking.report(me, b));
    if (p === '/api/tk/proof' && post) return body(1.2e7, b => tasking.proof(me, b));
    if (p === '/api/tk/call' && post) return body(2e3, b => tasking.call(me, b));
    if (p === '/api/tk/int/start' && post) return body(2e3, b => tasking.intStart(me, b));
    if (p === '/api/tk/int/add' && post) return body(4e3, b => tasking.intAdd(me, b));
    if (p === '/api/tk/int/mark' && post) return body(4e3, b => tasking.intMark(me, b));
    if (p === '/api/tk/int/remove' && post) return body(2e3, b => tasking.intRemove(me, b));
    if (p === '/api/tk/int/finish' && post) return body(2e3, b => tasking.intFinish(me, String(b.id || '')));
    if (p === '/api/tk/int/rewind' && post) return body(2e3, b => tasking.intRewind(me, String(b.id || '')));
    if (p === '/api/tk/submit' && post) return body(2e3, b => tasking.submit(me, String(b.id || '')));
    if (p === '/api/tk/ask' && post) return body(2e3, b => tasking.ask(me, String(b.id || '')));
    if (p === '/api/tk/cancel' && post) return body(2e3, b => tasking.cancel(me, String(b.id || '')));
    if (p === '/api/tk/file') { try { const f = tasking.file(me, q.get('id') || '', q.get('k') || ''); return fs.readFile(f.path, (e, d) => e ? send(res, 404, '') : (res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline; filename="' + String(f.name).replace(/[^\w.\- ]/g, '_') + '"', 'X-Content-Type-Options': 'nosniff' }), res.end(d))); } catch (e) { return json(res, e.code || 400, { error: e.message }); } }
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/photos/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/photos/status') return run(() => photos.status(me));
    if (p === '/api/photos/key' && post) return body(2e3, b => photos.setKey(me, b));
    if (p === '/api/photos/search') return run(() => photos.search(me, q.get('q') || ''));
    if (p === '/api/photos/job') return run(() => photos.jobSearch(me, q.get('q') || ''));
    if (p === '/api/photos/use' && post) return body(2e3, b => photos.use(me, b.id));
    if (p === '/api/photos/upload' && post) return body(9e6, b => photos.upload(me, b)); // a photo from the poster's own device
    if (p === '/api/photos/defaults' && post) return body(2e3, () => photos.fillDefaults(me));
    if (p === '/api/photos/defaults/list') return run(() => photos.defaultsList(me));
    if (p === '/api/photos/defaults/remove' && post) return body(2e3, b => photos.defaultsRemove(me, b));
    if (p === '/api/photos/defaults/add' && post) return body(2e3, b => photos.defaultsAdd(me, b));
    return json(res, 404, { error: 'Not found' });
  }
  if (p.startsWith('/api/vf/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    if (!me) return json(res, 401, { error: 'Sign in first.' });
    if (p === '/api/vf/me') return run(() => vflow.mine(me));
    if (p === '/api/vf/list') return run(() => vflow.list(me, q.get('scope') || 'active'));
    if (p === '/api/vf/create' && post) return body(2e4, b => vflow.create(me, b));
    if (p === '/api/vf/delete' && post) return body(1e4, b => vflow.remove(me, String(b.id || '')));
    if (p === '/api/vf/claim' && post) return body(1e4, b => vflow.claimPost(me, String(b.id || '')));
    if (p === '/api/vf/call' && post) return body(1e4, b => vflow.callApprove(me, String(b.id || '')));
    if (p === '/api/vf/oc') return run(() => vflow.ocList(me));
    if (p === '/api/vf/oc/open' && post) return body(1e4, b => vflow.ocOpen(me, String(b.id || '')));
    if (p === '/api/vf/oc/claim' && post) return body(1e4, b => vflow.ocClaim(me, String(b.id || ''), String(b.app || ''), b.on !== false));
    if (p === '/api/vf/oc/result' && post) return body(1e4, b => vflow.ocResult(me, b));
    if (p === '/api/vf/hropen' && post) return body(1e4, b => vflow.hrOpen(me, String(b.id || '')));
    if (p === '/api/vf/session' && post) return body(1e4, b => vflow.session(me, b));
    if (p === '/api/vf/rewind' && post) return body(1e4, b => vflow.rewind(me, String(b.id || '')));
    if (p === '/api/vf/rmok' && post) return body(1e4, b => vflow.rmApprove(me, String(b.id || '')));
    if (p === '/api/vf/remarks') return run(() => vflow.remarks(me, { day: q.get('day'), q: q.get('q') }));
    if (p === '/api/vf/draft') return run(() => vflow.draft(me));
    if (p === '/api/vf/edit' && post) return body(2e4, b => vflow.editVac(me, b));
    if (p === '/api/vf/report') return run(() => vflow.report(me, { id: q.get('id') || '' }));
    if (p === '/api/vf/health') return run(() => vflow.health(me));
    if (p === '/api/vf/complete' && post) return body(1e4, b => vflow.complete(me, String(b.id || '')));
    if (p === '/api/vf/interview' && post) return body(1e4, b => vflow.intApprove(me, String(b.id || '')));
    if (p === '/api/vf/upcoming') return run(() => vflow.upcoming(me));
    if (p === '/api/vf/start' && post) return body(1e4, b => vflow.startInt(me, String(b.id || '')));
    if (p === '/api/vf/cand' && post) return body(1e4, b => {
      const r = vflow.addCand(me, String(b.id || ''), String(b.app || ''), b.walk && typeof b.walk === 'object' ? b.walk : null);
      // Auto-update policy: a walk-in recipient who already has a client card gets that card
      // updated in place (no confirmation asked) — same phone or same name+gender wins.
      if (b.walk && b.walk.name) { try {
        const st = loadState(), dg = x => String(x || '').replace(/\D/g, '');
        const ph = dg(b.walk.phone), nm = String(b.walk.name).trim().toLowerCase();
        if (st && Array.isArray(st.cands)) {
          let hit = ph.length >= 8 ? st.cands.find(c => c.src === 'walk-in' && dg(c.phone) === ph) : null;
          if (!hit) hit = st.cands.find(c => c.src === 'walk-in' && String(c.name || '').trim().toLowerCase() === nm);
          if (hit) { hit.upd = Date.now(); if (['applied', 'screening'].includes(hit.st)) hit.st = 'interview'; commit(st); }
        }
      } catch (e) { /* never block the interview over the auto-update */ } }
      return r;
    });
    if (p === '/api/vf/candedit' && post) return body(6e3, b => vflow.editCand(me, b));
    if (p === '/api/vf/unscore' && post) return body(1e4, b => vflow.unscore(me, b));
    if (p === '/api/vf/save' && post) return body(1e4, b => vflow.saveUp(me, String(b.id || '')));
    if (p === '/api/vf/pushup' && post) return body(1e4, b => vflow.pushUp(me, String(b.id || '')));
    if (p === '/api/vf/shortlist' && post) return body(2e4, b => vflow.makeShortlist(me, b));
    if (p === '/api/vf/shortlist') return run(() => vflow.shortlistAnswers(me, q.get('id') || ''));
    if (p === '/api/vf/hrfilter' && post) return body(1e4, b => vflow.hrFilter(me, String(b.id || '')));
    if (p === '/api/vf/score' && post) return body(1e4, b => vflow.score(me, b));
    if (p === '/api/vf/absent' && post) return body(1e4, b => vflow.absent(me, b));
    if (p === '/api/vf/finish' && post) return body(1e4, b => vflow.finish(me, b));
    if (p === '/api/vf/results') return run(() => vflow.results(me, { day: q.get('day'), q: q.get('q'), min: q.get('min') }));
    if (p === '/api/vf/push' && post) return body(1e4, b => vflow.push(me, b));
    if (p === '/api/vf/calls') return run(() => vflow.callList(me));
    if (p === '/api/vf/called' && post) return body(1e4, b => vflow.called(me, b));
    if (p === '/api/vf/waiting') return run(() => vflow.waiting(me, { day: q.get('day') }));
    if (p === '/api/vf/served' && post) return body(1e4, b => vflow.served(me, b));
    if (p === '/api/vf/grants') return run(() => vflow.grantsView(me));
    if (p === '/api/vf/grant' && post) return body(1e4, b => vflow.setGrant(me, b));
    if (p === '/api/vf/keys') return run(() => vflow.keysView(me));
    if (p === '/api/vf/keys/forge' && post) return body(1e4, b => vflow.forge(me, b));
    if (p === '/api/vf/keys/revoke' && post) return body(1e4, b => vflow.revoke(me, String(b.id || '')));
    if (p === '/api/vf/db/unlock' && post) return body(1e4, b => vflow.unlock(me, b.key));
    if (p === '/api/vf/db') return run(() => vflow.dbList(me));
    if (p === '/api/vf/db/room') return run(() => vflow.dbRoom(me, { room: q.get('room'), day: q.get('day'), q: q.get('q') }));
    if (p === '/api/vf/db/export' && post) return body(1e4, b => vflow.dbExport(me, b));
    if (p === '/api/vf/dash') return run(() => vflow.dashboard(me));
    if (p === '/api/vf/ireport') return run(() => vflow.intPreview(me, q.get('day')));
    if (p === '/api/vf/ireport/send' && post) return body(1e4, b => vflow.intSend(me, b));
    if (p === '/api/vf/ireports') return run(() => vflow.intReports(me, { day: q.get('day') }));
    if (p === '/api/vf/ireport/get') return run(() => vflow.irGet(me, q.get('id') || ''));
    return send(res, 404, '');
  }

  // ---- CV studio: search a person, fill a CV from what they sent us, keep the CVs we make ----
  if (p.startsWith('/api/cv/')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    if (p === '/api/cv/search') return run(() => cvs.search(me, q.get('q') || ''));
    if (p === '/api/cv/person') return run(() => cvs.person(me, q.get('key') || ''));
    if (p === '/api/cv/read') return run(() => cvs.read(me, q.get('ref') || ''));
    if (p === '/api/cv/history') return run(() => cvs.history(me, q.get('key') || ''));
    if (p === '/api/cv/note' && post) return readBody(req, 2e4, buf => run(() => cvs.note(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/verify' && post) return readBody(req, 2e4, buf => run(() => cvs.verify(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/place' && post) return readBody(req, 2e4, buf => run(() => cvs.place(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/care' && post) return readBody(req, 2e4, buf => run(() => cvs.care(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/import' && post) return readBody(req, 3e6, buf => run(() => cvs.importCsv(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/drop' && post) return readBody(req, 12e6, buf => run(() => cvs.drop(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/file') { try { const f = cvs.raw(me, q.get('ref') || ''); return fs.readFile(f.file, (e, d) => e ? send(res, 404, '') : send(res, 200, d, f.type)); } catch (e) { return send(res, e.code || 400, e.message); } }
    if (p === '/api/cv/save' && post) return readBody(req, 4e5, buf => run(() => cvs.save(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/cv/remove' && post) return readBody(req, 1e4, buf => run(() => cvs.remove(me, String(JSON.parse(buf.toString() || '{}').id || ''))));
    return send(res, 404, '');
  }

  // ---- Urgent hiring (identity = trusted device; permission = Admin's grant) ----
  if (p.startsWith('/api/urgent/') || p.startsWith('/api/devices')) {
    const me = whoFrom(req), q = url.searchParams;
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    if (p === '/api/urgent/cfg' && !post) return run(() => { if (!hasIT(req)) urgent.need(me, 'admin'); return urgent.cfgView(); });
    if (p === '/api/urgent/me') return run(() => Object.assign(urgent.me(me), { signedIn: !!me }));

    if (p === '/api/urgent/room' && post) return readBody(req, 1e3, buf => run(() => urgent.setRoom(me, !!JSON.parse(buf.toString() || '{}').closed, hasIT(req))));
    if (p === '/api/devices' && !post) return run(() => deviceList(me, hasIT(req)));
    if (p === '/api/devices' && post) return readBody(req, 1e4, buf => run(() => { const b = JSON.parse(buf.toString() || '{}'); return approveDevice(me, b.id, !!b.ok, hasIT(req)); }));
    if (p === '/api/urgent/grants' && !post) return run(() => urgent.grantsView(me));
    if (p === '/api/urgent/grants' && post) return readBody(req, 1e4, buf => run(() => urgent.setGrant(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/urgent/cfg' && post) return readBody(req, 1e4, buf => run(() => { if (!hasIT(req)) urgent.need(me, 'admin'); return urgent.setCfg(JSON.parse(buf.toString() || '{}')); }));
    if (p === '/api/urgent/sync' && post) return run(async () => { urgent.need(me, urgent.rights(me).review ? 'review' : 'admin'); await urgent.sync(); return urgent.cfgView(); });
    if (p === '/api/urgent/archive' && !post) return run(() => urgent.archive(me, q.get('where') || ''));
    if (p === '/api/urgent/posts' && !post) return run(() => urgent.posts(me, q.get('where') || ''));
    if (p === '/api/urgent/asks' && !post) return run(() => urgent.asks(me));
    if (p === '/api/urgent/asks/set' && post) return readBody(req, 1e4, buf => run(() => urgent.askSet(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/urgent/asks/remove' && post) return readBody(req, 1e4, buf => run(() => urgent.askDel(me, JSON.parse(buf.toString() || '{}').id)));
    if (p === '/api/urgent/posts' && post) return readBody(req, 12e6, buf => run(async () => { const b = JSON.parse(buf.toString() || '{}'), j = await urgent.publish(me, b); if (b.vac && j && j.id) vflow.posted(me, String(b.vac), j.id, b.title, b.cap, b.until ? Date.parse(b.until) : Date.now() + (Number(b.hours) || 0) * 36e5); return j; }));
    if (p === '/api/urgent/posts/edit' && post) return readBody(req, 2e4, buf => run(() => urgent.editPost(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/urgent/doc') { try { const f = urgent.doc(me, q.get('app'), q.get('k')); return fs.readFile(f.file, (e, d) => e ? send(res, 404, '') : (res.setHeader('Content-Disposition', `inline; filename="${f.name}"`), send(res, 200, d, f.type))); } catch (e) { return send(res, e.code || 400, e.message); } }
    if (p === '/api/urgent/posts/remove' && post) return readBody(req, 1e4, buf => run(() => urgent.removePost(me, JSON.parse(buf.toString() || '{}').id)));
    if (p === '/api/urgent/apps') return run(() => urgent.apps(me, { scope: q.get('scope') || '', d: q.get('d') || '', where: q.get('where') || '' }));
    if (p === '/api/urgent/photo') { try { const f = urgent.photo(me, q.get('app'), q.get('n')); return fs.readFile(f.file, (e, d) => e ? send(res, 404, '') : send(res, 200, d, f.type)); } catch (e) { return send(res, e.code || 400, e.message); } }
    if (p === '/api/urgent/outcome' && post) return readBody(req, 1e4, buf => run(() => urgent.outcome(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/urgent/finish' && post) return readBody(req, 1e4, buf => run(() => urgent.finish(me, JSON.parse(buf.toString() || '{}'))));
    if (p === '/api/urgent/reopen' && post) return readBody(req, 1e4, buf => run(() => urgent.reopen(me, JSON.parse(buf.toString() || '{}').id)));
    if (p === '/api/urgent/report') return run(() => urgent.report(me));
    // Organisations polling & decisions (requires organisations grant or Admin)
    if (p === '/api/urgent/orgs/poll' && post) return readBody(req, 1e4, buf => run(async () => {
      const r = vflow.rights(me);
      if (!r.organisations && !r.admin) throw Object.assign(new Error('Admin hasn\'t given you the organisations permission.'), { code: 403 });
      return urgent.pollOrganisations(me);
    }));
    if (p === '/api/urgent/orgs/decision' && post) return readBody(req, 1e4, buf => run(async () => {
      const r = vflow.rights(me);
      if (!r.organisations && !r.admin) throw Object.assign(new Error('Admin hasn\'t given you the organisations permission.'), { code: 403 });
      return urgent.orgDecision(me, JSON.parse(buf.toString() || '{}'));
    }));
    if (p === '/api/urgent/orgs/crm-sync' && post) return readBody(req, 1e4, buf => run(async () => {
      const r = vflow.rights(me);
      if (!r.organisations && !r.admin) throw Object.assign(new Error('Admin hasn\'t given you the organisations permission.'), { code: 403 });
      const b = JSON.parse(buf.toString() || '{}');
      return urgent.syncEmployerToCrm(me, b.entity_id);
    }));
    return send(res, 404, '');
  }

  // ---- reports & AI (every position) ----
  if (p === '/api/activity') {
    const uid = url.searchParams.get('uid'), role = url.searchParams.get('role'), since = +url.searchParams.get('since') || 0;
    return json(res, 200, activity().filter(a => (!uid || a.uid === uid) && (!role || a.role === role) && (a.t || 0) >= since).reverse().slice(0, 2000));
  }
  if (p === '/api/ai/status') return json(res, 200, ai.status());
  if (p === '/api/ai/scan' && post) return jsonBody(req, res, 25e6, b => {
    if (!/^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(b.mime || '')) throw new Error('Use a photo (JPG/PNG) or a PDF.');
    return ai.scan({ data: String(b.data || ''), mime: b.mime });
  });
  if (p === '/api/ai/triage' && post) return jsonBody(req, res, 1e5, b => ai.triage({ text: b.text, kind: b.kind }));
  if (p === '/api/ai/report' && post) return jsonBody(req, res, 1e5, b => {
    const since = Date.now() - ({ daily: 1, weekly: 7, monthly: 30 }[b.period] || 1) * 864e5;
    const acts = activity().filter(a => (a.t || 0) >= since && (b.uid ? a.uid === b.uid : a.role === b.role)).reverse();
    if (!acts.length) return { text: 'There is no recorded activity for this person in this period yet.' };
    return ai.report({ who: b.who || POSITIONS[b.role], role: POSITIONS[b.role] || b.role, period: b.period, activity: acts, counts: { actions: acts.length } }).then(t => ({ text: t }));
  });
  if (p === '/api/ai/ask' && post) return jsonBody(req, res, 2e5, b => ai.ask({ question: b.question, history: b.history, who: b.who, role: POSITIONS[b.role] || b.role, snapshot: snapshot(loadState()) }).then(t => ({ text: t })));
  if (p === '/api/ai/match' && post) return jsonBody(req, res, 1e5, b => {
    const s = loadState() || blankState();
    const cands = s.cands.filter(c => !['hired', 'rejected'].includes(c.st)).map(c => ({ id: c.id, roleSought: c.role, location: c.location || '', skills: c.skills || '', notes: c.notes || '', stage: c.st }));
    if (!cands.length) return { ranking: [] };
    return ai.match({ vacancy: b.vacancy, candidates: cands });
  });

  // ---- company documents for the assistant (IT) ----
  if (p === '/api/docs' && req.method === 'GET') return json(res, 200, ai.listDocs());
  if (p === '/api/docs' && post) {
    if (!hasIT(req)) return send(res, 401, 'IT key required');
    return readBody(req, 15e6, buf => { try { json(res, 200, ai.saveDoc(url.searchParams.get('name'), buf)); } catch (e) { json(res, 400, { error: e.message }); } });
  }
  if (p === '/api/docs' && req.method === 'DELETE') { if (!hasIT(req)) return send(res, 401, 'IT key required'); return json(res, 200, ai.deleteDoc(url.searchParams.get('name'))); }

  // ---- IT only: move this office Hub into the cloud (one time) ----
  if (p === '/api/it/move' && post) {
    if (!hasIT(req)) return send(res, 401, 'IT key required');
    if (CLOUD) return json(res, 400, { error: 'This Hub is already the cloud Hub.' });
    return jsonBody(req, res, 1e4, b => migrate.send(b.to, String(b.code || '').trim().toUpperCase(), String(b.who || '').slice(0, 60)));
  }
  if (p === '/api/it/webjobs-key') { if (!hasIT(req)) return send(res, 401, 'IT key required'); if (!post) return json(res, 200, webjobs.keyView()); return jsonBody(req, res, 1e4, b => { const r = webjobs.setKey(b); appendActivity({ t: Date.now(), by: 'IT', text: 'changed the website jobs key' }); return r; }); }
  if (p === '/api/it/move-info' && !post) { if (!hasIT(req)) return send(res, 401, 'IT key required'); return json(res, 200, { cloud: CLOUD, movedTo: movedTo(), files: migrate.list().length }); }

  // ---- IT only: AI settings, update source, THE HUB UPDATE ----
  if (p.startsWith('/api/it/') && !hasIT(req)) return send(res, 401, 'IT key required');
  if (p === '/api/it/office-passcode' && !post) return json(res, 200, { code: OFFICE_KEY, url: CLOUD ? (process.env.HUB_PUBLIC_URL || 'https://hub.elitejobsrwanda.com') : '' });
  if (p.startsWith('/api/it/rehub')) return json(res, 410, { error: 'Rehub has been retired — its backup files stay on disk.' });
  if (p === '/api/it/ai' && post) return jsonBody(req, res, 1e5, b => ai.settings(b));
  if (p === '/api/it/ai/test' && post) return jsonBody(req, res, 1e4, () => ai.triage({ text: 'Test: the office printer is not printing.', kind: 'ticket' }).then(r => ({ ok: true, sample: r })));
  if (p === '/api/it/workbench' && post) return jsonBody(req, res, 2e5, b => ai.workbench({ mode: b.mode, history: b.history, message: b.message, systemContext: b.withCode ? activeHtml() : null }).then(t => ({ text: t })));
  if (p === '/api/it/source' && req.method === 'GET') { const c = readJSON(SRC_CFG, {}); return json(res, 200, Object.assign({}, c, { token: c.token ? 'set' : '' })); }
  if (p === '/api/it/source' && post) return jsonBody(req, res, 1e4, b => {
    const c = readJSON(SRC_CFG, {});
    if (typeof b.url === 'string') { b.url = b.url.trim(); if (b.url && !/^https:\/\//.test(b.url)) throw new Error('Use an https:// address.'); c.url = b.url.trim(); }
    if (typeof b.auto === 'boolean') c.auto = b.auto;
    if (typeof b.token === 'string' && b.token !== 'set') c.token = b.token.trim();
    writeJSON(SRC_CFG, c); return Object.assign({}, c, { token: c.token ? 'set' : '' });
  });
  if (p === '/api/it/source/check' && post) return jsonBody(req, res, 1e4, () => checkSource(true));
  if (p === '/api/it/hubupdate' && post) return jsonBody(req, res, 1e5, async b => {
    if (!b.idea || String(b.idea).trim().length < 8) throw new Error('Describe the idea in a sentence or two.');
    const r = await ai.hubUpdate({ html: activeHtml(), req: { idea: String(b.idea).slice(0, 4000), where: b.where, layout: b.layout, target: b.target, tools: b.tools } });
    fs.writeFileSync(path.join(PREVIEW_UI, 'index.html'), r.html);
    const meta = { from: 'ai', idea: b.idea, target: b.target, summary: r.summary, notes: r.notes, edits: r.edits, t: Date.now(), v: hashOf(Buffer.from(r.html)) };
    writeJSON(path.join(PREVIEW_UI, 'meta.json'), meta);
    const h = readJSON(HU_LOG, []); h.unshift(Object.assign({ status: 'preview' }, meta)); writeJSON(HU_LOG, h.slice(0, 100));
    return meta;
  });
  if (p === '/api/it/hubupdate/pending' && req.method === 'GET') {
    const has = fs.existsSync(path.join(PREVIEW_UI, 'index.html'));
    return json(res, 200, { pending: has ? readJSON(path.join(PREVIEW_UI, 'meta.json'), {}) : null, history: readJSON(HU_LOG, []).slice(0, 20) });
  }
  if (p === '/api/it/hubupdate/approve' && post) return jsonBody(req, res, 1e4, () => {
    const f = path.join(PREVIEW_UI, 'index.html');
    if (!fs.existsSync(f)) throw new Error('There is no preview waiting.');
    const html = fs.readFileSync(f, 'utf8'); ai.checkPage(html);
    const info = goLive(html); fs.unlinkSync(f);
    const h = readJSON(HU_LOG, []); if (h[0] && h[0].status === 'preview') h[0].status = 'deployed'; writeJSON(HU_LOG, h);
    return info;
  });
  if (p === '/api/it/hubupdate/discard' && post) return jsonBody(req, res, 1e4, () => {
    try { fs.unlinkSync(path.join(PREVIEW_UI, 'index.html')); } catch (e) {}
    const h = readJSON(HU_LOG, []); if (h[0] && h[0].status === 'preview') h[0].status = 'discarded'; writeJSON(HU_LOG, h);
    return { ok: true };
  });

  // ---- IT: deploy a new version of the system UI to everyone, live ----
  if (p === '/api/deploy' && post) {
    if (!hasIT(req)) return send(res, 401, 'IT key required');
    return readBody(req, 15e6, buf => {
      const html = buf.toString('utf8');
      try { ai.checkPage(html); } catch (e) { return send(res, 400, 'That file is not a working Elitejobs Hub system page. ' + e.message); }
      const s = uiStamp(html);
      if (s && (s < stampOf(path.join(activeUiDir(), 'index.html')) || s < stampOf(path.join(BUNDLED_UI, 'index.html')))) return send(res, 400, 'These screens are older than the Hub is running, so they were not used. Deploy the newest file instead.');
      json(res, 200, goLive(html));
    });
  }
  if (p === '/api/rollback' && post) {
    if (!hasIT(req)) return send(res, 401, 'IT key required');
    const prev = path.join(PREV_UI, 'index.html');
    if (!fs.existsSync(prev)) return send(res, 400, 'Nothing to roll back to.');
    const live = path.join(LIVE_UI, 'index.html'), cur = path.join(activeUiDir(), 'index.html'), swap = path.join(DATA_DIR, 'swap.html');
    fs.copyFileSync(cur, swap); fs.copyFileSync(prev, live); fs.copyFileSync(swap, prev); fs.unlinkSync(swap);
    const info = uiInfo(); broadcast({ type: 'ui', v: info.v });
    return json(res, 200, info);
  }
  // ---- IT: upload a new app installer (picked up by every PC's auto-updater) ----
  if (p === '/api/upload-app' && post) {
    if (!hasIT(req)) return send(res, 401, 'IT key required');
    const name = url.searchParams.get('name') || '';
    if (!/^(latest\.yml|Elitejobs[ -]Hub[ -]Setup[ -][\d.]+\.exe(\.blockmap)?)$/.test(name)) return send(res, 400, 'Unexpected file name: ' + name);
    const dest = path.join(UPDATES, name), tmp = dest + '.part', out = fs.createWriteStream(tmp);
    req.pipe(out);
    out.on('finish', () => { fs.renameSync(tmp, dest); send(res, 200, 'saved ' + name); });
    out.on('error', e => send(res, 500, e.message));
    return;
  }
  // ---- Staff page: email + password members, devices, grants (office passcode re-typed) ----
  if (p.startsWith('/api/staff/') || p.startsWith('/api/grants/')) {
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, (e.code >= 400 && e.code < 600) ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    const body = (n, fn) => readBody(req, n, buf => run(() => fn(JSON.parse(buf.toString() || '{}'))));
    const gate = fn => run(() => { staffpage.gate(req); return fn(); });
    if (p === '/api/staff/list' && req.method === 'GET') return gate(() => staffpage.list());
    if (p === '/api/staff/add' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.add(b, req); });
    if (p === '/api/staff/update' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.update(b, req); });
    if (p === '/api/staff/delete' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.remove(b, req); });
    if (p === '/api/staff/suspend' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.suspend(b, req); });
    if (p === '/api/staff/relife' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.relife(b, req); });
    if (p === '/api/staff/newpw' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.newpw(b, req); });
    if (p === '/api/staff/device' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.device(b, req); });
    if (p === '/api/staff/lock' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.lock(b, req); });
    if (p === '/api/staff/owner-recover' && post) return body(1e4, b => staffpage.recover(b, req));
    if (p === '/api/staff/owner-resume' && post) return body(1e4, () => staffpage.resume(req));
    if (p === '/api/grants/list' && req.method === 'GET') return gate(() => staffpage.grantsGet());
    if (p === '/api/grants/set' && post) return body(1e4, b => { staffpage.gate(req); return staffpage.grantsSet(b, req); });
  }
  if (p === '/api/auth/login' && post) {
    const run = fn => Promise.resolve().then(fn).then(r => json(res, 200, r)).catch(e => json(res, (e.code >= 400 && e.code < 600) ? e.code : 400, { error: e && e.message ? e.message : 'Something went wrong.' }));
    return readBody(req, 1e4, buf => { let b; try { b = JSON.parse(buf.toString() || '{}'); } catch (e) { return json(res, 400, { error: 'Bad request.' }); } return run(() => staffpage.login(b, req)); });
  }
  if (p.startsWith('/api/')) return send(res, 404, 'unknown');

  // ---- the IT safety page: always the built-in copy, so a bad update can't break it ----
  if (p === '/it') return fs.readFile(path.join(BUNDLED_UI, 'it.html'), (e, d) => e ? send(res, 404, 'missing') : send(res, 200, d, MIME['.html']));
  // ---- THE HUB UPDATE preview (read-only copy of the system with the proposed change) ----
  if (p === '/preview') return fs.readFile(path.join(PREVIEW_UI, 'index.html'), (e, d) => e ? send(res, 404, 'No preview waiting.') : send(res, 200, d, MIME['.html']));

  // ---- app auto-update feed ----
  if (p.startsWith('/updates/')) {
    const f = path.join(UPDATES, decodeURIComponent(p.slice('/updates/'.length)));
    if (!f.startsWith(UPDATES + path.sep)) return send(res, 403, '');
    return fs.stat(f, (e, st) => {
      if (e) return send(res, 404, 'no update');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Content-Length': st.size });
      fs.createReadStream(f).pipe(res);
    });
  }

  // ---- the system itself ----
  const dir = activeUiDir();
  const file = path.join(dir, p === '/' ? 'index.html' : decodeURIComponent(p));
  if (!file.startsWith(dir + path.sep)) return send(res, 403, '');
  fs.readFile(file, (err, data) => {
    if (err) {
      const fb = path.join(BUNDLED_UI, p === '/' ? 'index.html' : decodeURIComponent(p));
      if (!fb.startsWith(BUNDLED_UI + path.sep)) return send(res, 404, 'not found');
      return fs.readFile(fb, (e2, d2) => e2 ? send(res, 404, 'not found') : send(res, 200, d2, MIME[path.extname(fb)]));
    }
    send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
  });
}

// ---- live channel + who is online --------------------------------------------------
const wss = new WebSocketServer({ server });
function onlineIds() { const s = new Set(); wss.clients.forEach(c => { if (c.authed && c.uid) s.add(c.uid); }); return s; }
let lastPresence = '';
function pushPresence() { const ids = [...onlineIds()].sort(); const k = ids.join(','); if (k === lastPresence) return; lastPresence = k; broadcast({ type: 'presence', online: ids }); }
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  if (movedTo()) { ws.close(4010, 'moved'); return; }
  if (isLocked(req)) { ws.close(4029, 'blocked'); return; }
  if (url.searchParams.get('key') !== OFFICE_KEY) { wrongPasscode(req); ws.close(4001, 'wrong passcode'); return; }
  ws.authed = true;
  ws.send(JSON.stringify({ type: 'ui', v: uiVersion() }));
  const s = loadState();
  if (s) ws.send(JSON.stringify({ type: 'state', state: s }));
  ws.send(JSON.stringify({ type: 'presence', online: [...onlineIds()] }));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(String(raw)); } catch (e) { return; }
    if (m.type === 'hello' && typeof m.uid === 'string') { ws.uid = m.uid.slice(0, 20); lastPresence = ''; pushPresence(); try { staffpage.onHello(ws.uid, ws); } catch (e) {} }
  });
  ws.on('close', () => {
    if (ws.uid && !onlineIds().has(ws.uid)) {
      const st = loadState(); const p = st && st.staff.find(x => x.id === ws.uid);
      if (p) { p.last = Date.now(); saveState(st); }
    }
    pushPresence();
  });
});
// keep connections alive through routers that drop idle sockets
setInterval(() => wss.clients.forEach(c => { try { c.ping(); } catch (e) {} }), 25000);

// ---- nightly backup, quiet health note, access-log retention ----------------
const backup = makeBackup({ DATA_DIR });
function runBackup() { try { const r = backup.run(); if (r && r.files) lastBackupMs = Date.now(); } catch (e) { console.error('Backup failed:', (e && e.message) || e); } }
runBackup();
setInterval(runBackup, 24 * 3600e3).unref();
try {
  const cut = 'access-' + new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(DATA_DIR)) if (/^access-\d{4}-\d{2}-\d{2}\.log$/.test(f) && f < cut) { try { fs.unlinkSync(path.join(DATA_DIR, f)); } catch (e) {} }
} catch (e) {}
setInterval(() => {
  if (unexpectedErrors > 0 || (lastBackupMs && Date.now() - lastBackupMs > 36 * 3600e3)) {
    try { appendActivity({ t: Date.now(), by: 'System', uid: 'system', role: 'it', text: 'System check: ' + unexpectedErrors + ' unexpected error(s); last backup ' + (lastBackupMs ? Math.round((Date.now() - lastBackupMs) / 36e5) + 'h ago' : 'not taken yet') + '.' }); } catch (e) {}
    unexpectedErrors = 0;
  }
}, 24 * 3600e3).unref();

server.on('error', e => console.error('Hub server error:', e.message));
server.listen(PORT, CLOUD ? '127.0.0.1' : '0.0.0.0', () => console.log('Hub listening on ' + (CLOUD ? '127.0.0.1' : '0.0.0.0') + ':' + PORT + (CLOUD ? ' (cloud mode, behind Cloudflare Tunnel)' : '') + ' (data folder: ' + DATA_DIR + ')'));
module.exports = { OFFICE_KEY, IT_KEY, DATA_DIR };
