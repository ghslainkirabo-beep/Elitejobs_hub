// Staff page — the new way people join and sign in.
//   Admin adds a member (name, position, email, gender); the system generates a strong
//   password, shows it once, and stores only a slow salted hash. The password sleeps
//   (dormant) until Admin activates it for 24 hours so the member can sign in on one
//   more device — then that device is bound for life, like the first one (max two).
//   The built-in IT Support member (the developer) is grey: no Admin action ever touches
//   them; only they can use their own "Locked for admin staff" button.
//   Admin also grants individual rooms from the section under the member list.
const crypto = require('crypto');

const PW_AL = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I — easy to read aloud
const GRANT_ROOMS = ['staff', 'reports', 'attendance', 'log', 'leaves', 'visitors', 'tickets', 'cands', 'svc', 'form'];
const GRANT_LABELS = { staff: 'Users & access', reports: 'Reports', attendance: 'Attendance', log: 'Audit log', leaves: 'Leave', visitors: 'Visitors', tickets: 'Tickets', cands: 'Recruitment', svc: 'Services', form: 'Broadcast' };
const DAY = 864e5;

module.exports = function (deps) {
  const { loadState, commit, appendActivity, secEvent, devs, saveDevs, hashKey, realIp, hasOffice, isLocal, OFFICE_KEY, POSITIONS, realHolder, isRealAdmin, whoFrom, sendTo } = deps;

  const pwHash = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
  const genPw = () => { const b = crypto.randomBytes(15); let s = ''; for (let i = 0; i < 15; i++) s += PW_AL[b[i] % PW_AL.length]; return s; };
  const clean = v => String(v || '').replace(/[<>&"'`]/g, '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const isEmail = v => typeof v === 'string' && v.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
  const fail = (msg, code) => { throw Object.assign(new Error(msg), { code: code || 400 }); };
  const deptOf = p => p.builtin ? 'IT Support' : (p.role === 'it' ? 'IT Assistant' : (POSITIONS[p.role] || p.dept || ''));
  const find = (s, id) => (s.staff || []).find(x => x.id === String(id || '') && !x.left);

  // One sweep at boot: stamp the built-in developer (the real IT Support holder) and keep
  // every other IT-position member titled IT Assistant — only one IT Support exists, ever.
  function sweep() {
    const s = loadState(); if (!s) return;
    let ch = false;
    if (!s.grants) { s.grants = {}; ch = true; }
    if (!Array.isArray(s.relogins)) { s.relogins = []; ch = true; }
    const dev = realHolder(s, 'it');
    if (dev && !dev.builtin) { dev.builtin = true; ch = true; }
    (s.staff || []).forEach(p => { if (p.left || p.role !== 'it') return; const want = deptOf(p); if (p.dept !== want) { p.dept = want; ch = true; } });
    if (ch) commit(s);
  }

  // ---- opening the Staff office: no passcode any more — your signed-in device and your
  // role decide (the office key is still sent with every request by the Hub itself) ----
  function gate(req) {
    const me = whoFrom(req);
    if (!me) fail('This device isn’t linked to your account right now. On the Hub PC: close and open the Hub once. Anywhere else: sign in with your email and password (it approves the device at once), or ask Admin to approve this device in the Staff page → Registered devices.', 401);
    if (!(isRealAdmin(me) || me.builtin)) fail('The Staff page is only for Admin and IT Support.', 403);
    return me;
  }

  const deviceRows = uid => Object.entries(devs()).filter(([, d]) => d.uid === uid)
    .map(([h, d]) => ({ h: h.slice(0, 10), ok: !!d.ok, sus: !!d.sus, t: d.t || 0, last: d.last || 0 }));

  function list() {
    const s = loadState() || {};
    return (s.staff || []).filter(p => !p.left).map(p => ({
      id: p.id, name: p.name, role: p.role, dept: p.dept, gen: p.gen || '', email: p.email || '',
      builtin: !!p.builtin, devLock: !!p.devLock, suspended: p.on === false,
      pw: p.pw ? { set: p.pw.t || 0, active: (p.pwAct || 0) > Date.now(), until: p.pwAct || 0 } : null,
      devices: deviceRows(p.id)
    }));
  }

  function add(b, req) {
    const me = whoFrom(req); const s = loadState();
    const name = clean(b.name); if (name.length < 2) fail('A name is needed.');
    const role = String(b.role || ''); if (!POSITIONS[role]) fail('A position is needed.');
    const email = String(b.email || '').trim().toLowerCase(); if (!isEmail(email)) fail('A valid email is needed.');
    if ((s.staff || []).some(x => !x.left && x.email === email)) fail('That email is already registered to someone.');
    if ((s.staff || []).some(x => !x.left && x.role === role && x.name.toLowerCase() === name.toLowerCase())) fail('Someone with that name and position is already in the list.');
    const now = Date.now();
    s.empSeq = (s.empSeq || 0) + 1;
    const salt = crypto.randomBytes(16).toString('hex');
    const pw = genPw();
    const p = {
      id: 'ELR-' + String(s.empSeq).padStart(4, '0'), name, role,
      dept: role === 'it' ? 'IT Assistant' : POSITIONS[role],
      email, gen: b.gen === 'male' || b.gen === 'female' ? b.gen : '',
      joined: now, last: now, on: true, _u: now,
      pw: { salt, h: pwHash(pw, salt), t: now },
      pwAct: now + DAY,   // active for the first day so the new member can sign in once
      forceLogin: false
    };
    s.staff.push(p);
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: 'added ' + p.name + ' to Staff members (' + p.id + ' · ' + p.dept + ')' });
    secEvent(p.name + ' (' + p.dept + ') was added to Staff members by ' + me.name + '.', ['admin', 'it']);
    return { ok: true, id: p.id, password: pw };
  }

  function scheduleInto(s, uid, why, delay) {
    const owner = (s.staff || []).find(x => x.id === uid);
    if (owner && owner.builtin) return; // the owner is never asked to sign in again
    if (!Array.isArray(s.relogins)) s.relogins = [];
    const i = s.relogins.findIndex(r => r.uid === uid);
    const rec = { uid, why, due: Date.now() + delay };
    if (i >= 0) s.relogins[i] = rec; else s.relogins.push(rec);
  }

  function update(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin && me.id !== p.id) fail('That member is built into the system and can’t be changed.', 403);
    const now = Date.now(); const changed = []; let password = null;
    if (b.name !== undefined && b.name !== null) {
      const n = clean(b.name); if (n.length < 2) fail('A name needs at least 2 letters.');
      if (n !== p.name) { p.name = n; changed.push('name'); }
    }
    if (b.role !== undefined && b.role !== null && b.role !== p.role) {
      if (!POSITIONS[b.role]) fail('Unknown position.');
      if (p.builtin) fail('The built-in member stays in IT Support.', 403);
      p.role = b.role; changed.push('position');
    }
    if (b.gen !== undefined && b.gen !== null) {
      const g = b.gen === 'male' || b.gen === 'female' ? b.gen : '';
      if (g !== (p.gen || '')) { p.gen = g; changed.push('gender'); }
    }
    if (b.email !== undefined && b.email !== null) {
      const em = String(b.email).trim().toLowerCase();
      if (p.email) { if (em && em !== p.email) fail('Email and password can’t be changed after setup.'); }
      else if (em) {
        if (!isEmail(em)) fail('A valid email is needed.');
        if ((s.staff || []).some(x => x !== p && !x.left && x.email === em)) fail('That email is already registered to someone.');
        p.email = em; changed.push('email');
        if (!p.pw) { const salt = crypto.randomBytes(16).toString('hex'); password = genPw(); p.pw = { salt, h: pwHash(password, salt), t: now }; }
        p.pwAct = now + DAY; // active for a day so they can complete their first sign-in
      }
    }
    if (!changed.length) fail('Nothing to update.');
    p.dept = deptOf(p); p._u = now;
    const reauth = changed.includes('email') || changed.includes('position'); // only sign-in-relevant changes ask for a fresh sign-in — cosmetic edits (name, gender) must not bounce colleagues back to login
    if (reauth && p.email && !p.builtin) p.forceLogin = true;  // this person now signs in with email + password — never the owner
    if (reauth) scheduleInto(s, p.id, 'update', 60e3);         // their screen restarts to the login page in one minute
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: 'updated ' + changed.join(' + ') + ' of ' + p.name + ' (' + p.id + ')' });
    return { ok: true, password };
  }

  function remove(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin) fail('That member is built into the system and can’t be removed.', 403);
    const now = Date.now();
    p.left = true; p.on = false; p._u = now;
    const D = devs(); Object.keys(D).forEach(h => { if (D[h].uid === p.id) delete D[h]; }); saveDevs(D);
    if (s.grants) delete s.grants[p.id];
    scheduleInto(s, p.id, 'deleted', 0);
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: 'removed ' + p.name + ' (' + p.id + ') from the Hub — signed out on all devices' });
    secEvent(p.name + ' (' + p.dept + ') was removed from the Hub by ' + me.name + '.', ['admin', 'it']);
    return { ok: true };
  }

  function suspend(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin) fail('That member is built into the system and can’t be suspended.', 403);
    const on = !!b.on, now = Date.now();
    p.on = on; p._u = now;
    if (on) { if (p.pw) p.pwAct = now + DAY; }              // coming back: password active 24h so they can sign in
    else { p.forceLogin = true; scheduleInto(s, p.id, 'suspended', 0); }
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: (on ? 'restored the access of ' : 'suspended ') + p.name + ' (' + p.id + ')' });
    secEvent(p.name + ' (' + p.dept + ') was ' + (on ? 'restored' : 'suspended') + ' by ' + me.name + '.', ['admin', 'it']);
    return { ok: true };
  }

  function relife(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin && me.id !== p.id) fail('That member is built into the system.', 403);
    if (!p.pw) fail('No password yet — set their email first with Update.');
    const now = Date.now();
    p.pwAct = now + DAY; p._u = now;
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: 'activated the password of ' + p.name + ' for 24 hours' });
    return { ok: true, until: p.pwAct };
  }

  function device(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin && me.id !== p.id) fail('That member is built into the system.', 403);
    const h = String(b.h || ''); if (!/^[0-9a-f]{6,64}$/.test(h)) fail('That device isn’t known.');
    const D = devs(); const key = Object.keys(D).find(k => k.startsWith(h) && D[k].uid === p.id);
    if (!key) fail('That device isn’t registered to this member.', 404);
    const act = String(b.act || ''); const now = Date.now(); let what;
    if (act === 'approve') { D[key].ok = true; what = 'approved a device of '; }
    else if (act === 'sus') { D[key].sus = true; what = 'suspended a device of '; }
    else if (act === 'unsus') { delete D[key].sus; what = 'restored a device of '; }
    else if (act === 'del') { delete D[key]; what = 'removed a device of '; }
    else fail('Unknown device action.');
    saveDevs(D);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: what + p.name + ' (' + p.id + ')' });
    return { ok: true };
  }

  function newpw(b, req) {
    const me = whoFrom(req); const s = loadState();
    const p = find(s, b.id); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin && me.id !== p.id) fail('That member is built into the system.', 403);
    if (!p.pw) fail('No password yet — set their email first with Update.');
    const now = Date.now();
    const salt = crypto.randomBytes(16).toString('hex');
    const pw = genPw();
    p.pw = { salt, h: pwHash(pw, salt), t: now };
    p.pwAct = now + DAY; p._u = now;
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: 'issued a new password for ' + p.name + ' (' + p.id + ')' });
    secEvent('A new password was issued for ' + p.name + ' (' + p.id + ') by ' + me.name + '.', ['admin', 'it']);
    return { ok: true, password: pw };
  }

  // The Hub computer itself can reissue the built-in member's password (owner locked out after an
  // update). Reachable only from this computer: the request must come from loopback.
  function recover(b, req) {
    const addr = (req.socket && req.socket.remoteAddress) || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(addr)) fail('This only works on the Hub computer itself.', 403);
    const s = loadState();
    const p = (s.staff || []).find(x => x.builtin && !x.left);
    if (!p) fail('The built-in member wasn\u2019t found on this Hub.', 404);
    if (!p.email) fail('This account has no email yet \u2014 sign in with name and position instead.', 400);
    const now = Date.now();
    const salt = crypto.randomBytes(16).toString('hex');
    const pw = genPw();
    p.pw = { salt, h: pwHash(pw, salt), t: now };
    p.pwAct = now + DAY; p._u = now;
    commit(s);
    appendActivity({ t: now, by: p.name, uid: p.id, role: p.role, text: 'issued a new password for themself from the Hub computer' });
    secEvent('A new password was issued for ' + p.name + ' from the Hub computer.', ['admin', 'it']);
    return { ok: true, password: pw };
  }

  // The Hub computer itself: the built-in owner walks straight back into their portal —
  // no password, no sign-in — because this very device is already bound to them.
  function resume(req) {
    const local = isLocal(req);
    const s = loadState();
    const owner = (s.staff || []).find(x => x.builtin && !x.left);
    if (!owner) fail('The built-in member wasn\u2019t found on this Hub.', 404);
    const k = String(req.headers['x-dev-key'] || '');
    const d = k ? devs()[hashKey(k)] : null;
    let who = null;
    if (d) {
      if (!d.ok || d.sus) fail('This device isn\u2019t approved to open the Hub right now. Ask Admin in the Staff page.', 403);
      const q = (s.staff || []).find(x => x.id === d.uid && !x.left);
      if (q && q.builtin) who = q;   // the owner\u2019s own registered device: walks in from anywhere
      else if (q) who = q;           // ANY person's own approved device continues their session, from anywhere — restart never returns them to the login form
      else if (local) who = owner;   // odd binding on the Hub computer: the owner
      // the device belongs to someone else (or to nobody): password, like everyone else
    } else if (local) {
      who = owner;                   // no key at all on the Hub computer: the owner
    }
    if (!who) fail('Sign in with your email and password.', 403);
    if (who.on === false) fail('Your access is suspended. Ask Admin to enable it again.', 403);
    // any pending \u201csign in again\u201d nudge from an update is dropped: they stay in
    if (Array.isArray(s.relogins) && s.relogins.some(r => r.uid === who.id)) {
      s.relogins = s.relogins.filter(r => r.uid !== who.id);
      commit(s);
    }
    return { ok: true, id: who.id, name: who.name, role: who.role, dept: who.dept };
  }

  function lock(b, req) {
    const me = whoFrom(req); const s = loadState();
    if (!me.builtin) fail('Only the built-in member can use this.', 403);
    const now = Date.now();
    me.devLock = !me.devLock; me._u = now;
    commit(s);
    appendActivity({ t: now, by: me.name, uid: me.id, role: me.role, text: me.devLock ? 'locked their account against Admin actions' : 'unlocked their account' });
    return { ok: true, locked: !!me.devLock };
  }

  function grantsGet() { const s = loadState() || {}; return s.grants || {}; }

  function grantsSet(b, req) {
    const me = whoFrom(req); const s = loadState();
    const room = String(b.room || ''); if (!GRANT_ROOMS.includes(room)) fail('Unknown room.');
    const p = find(s, b.uid); if (!p) fail('That member isn’t in the list.', 404);
    if (p.builtin) fail('The built-in member is already built in — grants aren’t needed.', 403);
    if (!s.grants) s.grants = {};
    const cur = Array.isArray(s.grants[p.id]) ? s.grants[p.id].slice() : [];
    const on = !!b.on, has = cur.includes(room);
    if (on === has) return { ok: true, grants: s.grants };
    const next = on ? cur.concat(room) : cur.filter(x => x !== room);
    if (next.length) s.grants[p.id] = next; else delete s.grants[p.id];
    commit(s);
    appendActivity({ t: Date.now(), by: me.name, uid: me.id, role: me.role, text: (on ? 'granted ' : 'took away ') + (GRANT_LABELS[room] || room) + ' for ' + p.name });
    return { ok: true, grants: s.grants };
  }

  // ---- signing in: email + password, only while Admin has the password active (24h) ----
  const tries = new Map();
  function login(b, req) {
    const ip = realIp(req);
    const t = tries.get(ip) || { n: [], lock: 0 };
    t.n = (t.n || []).filter(x => Date.now() - x < 15 * 6e4);
    if (t.lock > Date.now()) fail('Too many wrong tries from this place. Wait 15 minutes.', 429);
    const s = loadState() || {};
    const em = String(b.email || '').trim().toLowerCase();
    const pass = String(b.pass || '');
    const p = (s.staff || []).find(x => !x.left && x.email === em);
    const miss = msg => { t.n.push(Date.now()); if (t.n.length >= 5) { t.lock = Date.now() + 15 * 6e4; t.n = []; secEvent('5 wrong sign-in tries from one place. Sign-in from there stops for 15 minutes.', ['admin', 'it']); } tries.set(ip, t); fail(msg, 401); };
    if (!p || !p.pw) miss('The email or password is wrong.');
    let ok = false;
    try { ok = crypto.timingSafeEqual(Buffer.from(pwHash(pass, p.pw.salt), 'hex'), Buffer.from(p.pw.h, 'hex')); } catch (e) { ok = false; }
    if (!ok) miss('The email or password is wrong.');
    if (p.on === false) fail('This account is suspended. Ask Admin to enable it again.', 403);
    if (!(p.pwAct > Date.now())) fail('This password is inactive. Ask Admin to activate it for 24 hours.', 403);
    const k = String(b.dev || ''); if (!/^[a-f0-9]{32,64}$/.test(k)) fail('This browser has no device key. Reload the page.', 400);
    const h = hashKey(k), D = devs(), was = D[h];
    const mine = Object.entries(D).filter(([, d]) => d.uid === p.id && d.ok && !d.sus);
    if (!(was && was.uid === p.id) && mine.length >= 2) fail('Two devices are already registered for ' + p.name + '. Ask Admin to remove one first.', 409);
    const now = Date.now();
    if (was && was.uid !== p.id) secEvent('A device that belonged to ' + (((s.staff.find(x => x.id === was.uid)) || {}).name || 'someone else') + ' was used to sign in as ' + p.name + '.', ['admin', 'it']);
    D[h] = { uid: p.id, ok: true, t: (was && was.t) || now, last: now, via: 'pw' };
    saveDevs(D);
    p.last = now; p._u = now; p.forceLogin = false;
    commit(s);
    tries.delete(ip);
    const fresh = !(was && was.uid === p.id);
    appendActivity({ t: now, by: p.name, uid: p.id, role: p.role, text: 'signed in with email and password' + (fresh ? ' on a new device' : ' on their device') });
    if (fresh) secEvent(p.name + ' (' + p.dept + ') signed in on a new device with their password.', ['admin', 'it']);
    return { id: p.id, name: p.name, role: p.role, dept: p.dept };
  }

  // ---- the one-minute restart: only the person who was updated is told, never anyone else ----
  function onHello(uid, ws) {
    const s = loadState(); if (!s || !Array.isArray(s.relogins) || !s.relogins.length) return;
    const meNow = (s.staff || []).find(x => x.id === uid);
    if (meNow && meNow.builtin && s.relogins.some(r => r.uid === uid)) { // the owner stays signed in: drop any queued nudge
      s.relogins = s.relogins.filter(r => r.uid !== uid);
      commit(s);
      return;
    }
    const now = Date.now();
    const due = s.relogins.filter(r => r.uid === uid && r.due <= now);
    if (!due.length) return;
    due.forEach(r => { try { const who = (s.staff || []).find(x => x.id === r.uid); ws.send(JSON.stringify({ type: 'relogin', uid: r.uid, why: r.why, builtin: !!(who && who.builtin) })); } catch (e) {} });
    s.relogins = s.relogins.filter(r => !(r.uid === uid && r.due <= now));
    commit(s);
  }
  function tick() {
    const s = loadState(); if (!s || !Array.isArray(s.relogins) || !s.relogins.length) return;
    const now = Date.now(), before = s.relogins.length;
    s.relogins = s.relogins.filter(r => { if (r.due > now) return true; const who = (s.staff || []).find(x => x.id === r.uid); if (who && who.builtin) return false; return sendTo(r.uid, { type: 'relogin', uid: r.uid, why: r.why, builtin: !!(who && who.builtin) }) < 1; });
    if (s.relogins.length !== before) commit(s);
  }
  setInterval(tick, 10000).unref();

  // One-time identity reset (v1.9.12): remove the old built-in IT Support account
  // completely — its email+password sign-in, its registered devices and its sign-in
  // nudges go with it — so the very next person to set up becomes the one and only
  // IT Support (register() stamps the first real IT Support as the built-in owner).
  function resetOwner() {
    const s = loadState(); if (!s) return;
    if (s.ownerReset) return;
    const gone = (s.staff || []).filter(x => x.builtin);
    if (gone.length) {
      const ids = gone.map(x => x.id);
      s.staff = (s.staff || []).filter(x => !x.builtin);
      s.relogins = (s.relogins || []).filter(r => !ids.includes(r.uid));
      const dv = devs(); let dc = false;
      for (const h of Object.keys(dv)) if (dv[h] && ids.includes(dv[h].uid)) { delete dv[h]; dc = true; }
      if (dc) saveDevs(dv);
      try { appendActivity({ t: Date.now(), by: 'system', uid: '', role: 'it', text: 'the old IT Support account was removed — one fresh IT Support can be set up' }); } catch (e) {}
      console.log('Owner reset: the old IT Support account was removed. One fresh IT Support can be set up.');
    }
    s.ownerReset = 1;
    commit(s);
  }

  return { sweep, resetOwner, gate, list, add, update, remove, suspend, relife, device, newpw, recover, resume, lock, login, grantsGet, grantsSet, onHello };
};
