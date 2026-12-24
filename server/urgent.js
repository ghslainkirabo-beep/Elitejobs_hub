// Urgent hiring -- the Hub side.
// • Admin grants two separate permissions per person: Post (publish urgent jobs to the
//   website) and Review (see applicants, call them, record the outcome). Admin has both.
// • Every minute the Hub collects new applications from the website's back-end, saves
//   them (with their 3 photos) here in the office, then tells the website to delete them.
// • The website never reaches into the Hub; the Hub always calls out.
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');

module.exports = function makeUrgent({ DATA_DIR, loadState, broadcast, appendActivity, secEvent, vflow }) {
  const F = n => path.join(DATA_DIR, n);
  const GR = F('urgent-grants.json'), CFG = F('urgent-config.json'), APPS = F('urgent-apps.json'), PH = F('urgent-photos'), ASKS = F('abroad-asks.json');
  // the two chapters: Rwanda (Urgent hiring) and Abroad. A job or applicant is abroad when its country isn't Rwanda.
  const isAbroad = x => !!x && !!x.country && x.country !== 'RW', inWhere = (x, w) => w === 'abroad' ? isAbroad(x) : w === 'rw' ? !isAbroad(x) : true;
  fs.mkdirSync(PH, { recursive: true });
  const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const wj = (f, o) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o, null, 1)); fs.renameSync(t, f); };
  const err = (m, code) => Object.assign(new Error(m), { code: code || 400 });
  const staff = () => ((loadState() || {}).staff || []);
  const person = id => staff().find(s => s.id === id);
  const OUTCOMES = { 'no-answer': "Didn't pick up", 'not-available': 'Not available', 'not-interested': 'Not engaged', 'coming': 'Coming on site', 'member': 'Already a member' };

  // ---------------- permissions ----------------
  let powerHook = null; const setPowerHook = f => { powerHook = f; };
  function rights(p) {
    if (!p) return { post: false, review: false, admin: false };
    if (p.role === 'admin' && !p.name.includes('@')) return { post: true, review: true, admin: true }; // only the one real Admin
    const g = rj(GR, {})[p.id] || {}, x = powerHook ? powerHook(p) : {};   // powers given in Grant power count here too
    return { post: !!g.post || !!x.post, review: !!g.review || !!x.review, admin: false };
  }
  function need(p, what) {
    if (!p) throw err('Sign in on this device first.', 401);
    if (p.on === false) throw err('Your access is suspended.', 403);
    const r = rights(p);
    if (!r[what]) throw err(what === 'admin' ? 'Only Admin can do this.' : "Admin hasn't given you this permission.", 403);
    return r;
  }
  // Helper to check if person has organisations permission (via vflow rights) OR is Admin
  function hasOrgsPermission(p) {
    if (!p) return false;
    const r = rights(p);
    if (r.admin) return true;
    try {
      const vf = vflow ? vflow.rights(p) : { organisations: false };
      return !!vf.organisations;
    } catch (e) {
      return false;
    }
  }
  function needOrgs(p) {
    if (!p) throw err('Sign in on this device first.', 401);
    if (p.on === false) throw err('Your access is suspended.', 403);
    if (!hasOrgsPermission(p)) throw err("Admin hasn't given you the organisations permission.", 403);
    return rights(p);
  }
  function grantsView(p) {
    need(p, 'admin');
    const g = rj(GR, {});
    return { staff: staff().filter(s => !(s.role === 'admin' && !s.name.includes('@'))).map(s => ({ id: s.id, name: s.name, role: s.role, dept: s.dept })), grants: g };
  }
  function setGrant(p, b) {
    need(p, 'admin');
    const who = person(String(b.uid || ''));
    if (!who) throw err('Choose a person.');
    if (who.role === 'admin' && !who.name.includes('@')) throw err('Admin already has every permission.');
    const g = rj(GR, {});
    const post = !!b.post, review = !!b.review;
    if (!post && !review) delete g[who.id]; else g[who.id] = { post, review, by: p.name, t: Date.now() };
    wj(GR, g);
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `set urgent-hiring access for ${who.name} (${who.dept}): ${[post && 'post', review && 'review'].filter(Boolean).join(' + ') || 'none'}` });
    broadcast({ type: 'urgent', kind: 'grants' });
    return { ok: true, grants: g };
  }

  // ---------------- connection to the website ----------------
  const cfg = () => rj(CFG, {});
  function cfgView() { const c = cfg(); return { site: c.site || '', hasToken: !!c.token, lastSync: c.lastSync || null, lastError: c.lastError || '', live: !!(c.site && c.token) }; }
  function setCfg(b) {
    const c = cfg(), site = String(b.site || '').trim().replace(/\/+$/, '');
    if (site && !/^https?:\/\/[\w.-]+(:\d+)?$/.test(site)) throw err('Use the website address, like https://elitejobsrwanda.com');
    if (site) c.site = site;
    if (typeof b.token === 'string' && b.token.trim()) c.token = b.token.trim();
    if (typeof b.signingSecret === 'string' && b.signingSecret.trim()) c.signingSecret = b.signingSecret.trim();
    c.lastError = ''; wj(CFG, c); setTimeout(sync, 50); return cfgView();
  }
  async function remote(p, opt = {}) {
    const c = cfg(); if (!c.site || !c.token) throw err("The Hub isn't connected to the website yet. Admin or IT can connect it in Urgent hiring → Website connection.", 409);
    const r = await fetch(c.site + p, { ...opt, headers: { Authorization: 'Bearer ' + c.token, ...(opt.headers || {}) }, signal: AbortSignal.timeout(20000) });
    if (r.status === 401) throw err("The website refused the Hub's key. Check the key in Website connection.", 502);
    if (!r.ok) { let m = ''; try { m = (await r.json()).error; } catch (e) {} throw err(m || 'The website answered ' + r.status + '.', 502); }
    return r;
  }
  // ---------- HMAC signing for Hub → Website orgs polling ----------
  const enc = new TextEncoder();
  async function hmacSign(secret, timestamp, bodyText) {
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(timestamp + '.' + bodyText));
    return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  async function pollOrganisations(p) {
    needOrgs(p); // Admin or staff with organisations grant can poll
    const c = cfg();
    if (!c.site || !c.token) throw err("The Hub isn't connected to the website yet.", 409);
    if (!c.signingSecret) throw err("Hub signing secret not configured. Set it in Urgent hiring → Website connection.", 409);

    const now = Date.now();
    const nonce = crypto.randomBytes(16).toString('hex');

    // Poll organisations from the unified endpoint
    const bodyText = JSON.stringify({ nonce, timestamp: now });
    const signature = await hmacSign(c.signingSecret, now, bodyText);

    let employers = [], partners = [];
    try {
      const res = await fetch(c.site + '/api/hub/orgs', {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + c.token,
          'X-Hub-Token': c.token,
          'X-Hub-Signature': signature,
          'X-Hub-Timestamp': String(now),
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) {
        const data = await res.json();
        employers = (data.employers || []).map(e => ({ ...e, type: 'employer' }));
        partners = (data.partners || []).map(p => ({ ...p, type: 'partner' }));
      }
    } catch (e) { /* ignore individual failures */ }

    appendActivity({ t: now, by: p.name, uid: p.id, role: p.role, text: `polled organisations from website: ${employers.length} employers, ${partners.length} partners` });
    return { employers, partners, polledAt: now };
  }

  // a small copy of a flyer for the website's urgent list (shown 64×80 there); the full flyer still opens when tapped.
  // Made with the desktop app's own picture tools, so it only works inside the app (not when the server runs alone).
  function smallCopy(buf) {
    try {
      const { nativeImage } = require('electron'); if (!nativeImage) return null;
      const im = nativeImage.createFromBuffer(buf); if (im.isEmpty()) return null;
      const { width: w, height: h } = im.getSize(), k = Math.min(1, 300 / Math.min(w, h));
      const out = (k < 1 ? im.resize({ width: Math.round(w * k), height: Math.round(h * k), quality: 'best' }) : im).toJPEG(80);
      return out.length && out.length < 3e5 ? { mime: 'image/jpeg', b64: out.toString('base64') } : null;
    } catch (e) { return null; }
  }
  // flyers posted before small copies existed get one, a few at a time
  let thumbing = false;
  async function thumbs() {
    if (thumbing || fs.existsSync(F('moved.json'))) return; const c = cfg(); if (!c.site || !c.token) return; thumbing = true;
    try {
      const { posts } = await (await remote('/api/hub/posts')).json();
      for (const x of posts.filter(x => x.hasimg && !x.hasthumb && !x.removed && x.expires > Date.now()).slice(0, 5)) {
        const r = await fetch(c.site + '/api/urgent/img/' + encodeURIComponent(x.id), { signal: AbortSignal.timeout(20000) }); if (!r.ok) continue;
        const t = smallCopy(Buffer.from(await r.arrayBuffer())); if (!t) break;
        await remote(`/api/hub/posts/${encodeURIComponent(x.id)}/thumb`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(t) });
      }
    } catch (e) { /* tried again in a few minutes */ } finally { thumbing = false; }
  }
  setInterval(thumbs, 5 * 60000).unref(); setTimeout(thumbs, 45000);

  // ---------------- collecting applications (every minute) ----------------
  let syncing = false;
  async function sync() {
    if (fs.existsSync(F('moved.json'))) return; // this Hub moved to the cloud: the new one collects applications now
    const c = cfg(); if (!c.site || !c.token || syncing) return;
    syncing = true;
    try {
      const { apps } = await (await remote('/api/hub/apps')).json();
      const have = rj(APPS, []), fresh = [];
      let bad = 0;
      for (const a of apps) {
        try {                                                  // one broken application must never block the ones behind it
          const dupOf = !have.some(x => x.id === a.id) && have.find(x => x.post === a.post && posKey(x) === posKey(a) && samePerson(x.data, a.data || {}));
          if (dupOf) {                                         // the same person applied to the same job again: kept once, logged
            appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `a repeat application from ${String((a.data && a.data.name) || 'someone').slice(0, 60)} for "${posName(a)}" was not added -- they had already applied` });
          } else if (!have.some(x => x.id === a.id)) {
            const photos = [];
            for (let n = 0; n < 3; n++) {
              {
                const r = await remote(`/api/hub/apps/${encodeURIComponent(a.id)}/photo/${n}`);
                const ext = (r.headers.get('content-type') || '').includes('png') ? 'png' : (r.headers.get('content-type') || '').includes('webp') ? 'webp' : 'jpg';
                const name = `${a.id}-${n}.${ext}`; const bytes = Buffer.from(await r.arrayBuffer());
                if (!bytes.length) throw new Error('Empty application attachment');
                fs.writeFileSync(path.join(PH, name), bytes, { flush: true }); photos.push(name);
              }
            }
            const docs = {};                                     // the CV (n=3) and diploma (n=4) the post asked for
            for (const [k, n] of [['cv', 3], ['dip', 4]]) {
              if (!((a.data && a.data.files) || []).includes(k)) continue;
              {
                const r = await remote(`/api/hub/apps/${encodeURIComponent(a.id)}/photo/${n}`), ct = r.headers.get('content-type') || '';
                const ext = ct.includes('pdf') ? 'pdf' : ct.includes('openxml') ? 'docx' : ct.includes('msword') ? 'doc' : ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
                const name = `${a.id}-${k}.${ext}`; const bytes = Buffer.from(await r.arrayBuffer());
                if (!bytes.length) throw new Error('Empty application attachment');
                fs.writeFileSync(path.join(PH, name), bytes, { flush: true }); docs[k] = name;
              }
            }
            const rec = { id: a.id, post: a.post, title: a.title || (a.data && a.data.job) || 'Urgent job', country: a.country || (a.data && a.data.country) || 'RW', created: a.created, got: Date.now(), data: a.data || {}, photos, docs, status: 'new' };
            wj(APPS, [...have, rec]); have.push(rec); fresh.push(rec);
          }
          await remote(`/api/hub/apps/${encodeURIComponent(a.id)}/ack`, { method: 'POST' }); // the website deletes its copy
        } catch (e) { bad++; }
      }
      const c2 = cfg(); c2.lastSync = Date.now(); c2.lastError = bad ? bad + " application" + (bad > 1 ? 's' : '') + " couldn't be collected yet -- trying again in a minute" : ""; wj(CFG, c2);
      if (fresh.length) {
        broadcast({ type: 'urgent', kind: 'new', n: fresh.length, title: fresh[0].title });
        appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `${fresh.length} new urgent-job application${fresh.length > 1 ? 's' : ''} arrived from the website` });
      }
      // Abroad enquiries from the Abroad page
      try {
        const { asks } = await (await remote('/api/hub/abroad-ask')).json(), list = rj(ASKS, []), got = [];
        for (const q of asks || []) { if (!list.some(x => x.id === q.id)) { const d = q.data || {}; const r = { id: q.id, created: q.created, got: Date.now(), name: String(d.name || '').slice(0, 60), phone: String(d.phone || '').slice(0, 20), country: String(d.country || '').slice(0, 2), work: String(d.work || '').slice(0, 60), status: 'new' }; list.push(r); got.push(r) }
          wj(ASKS, list); await remote(`/api/hub/abroad-ask/${encodeURIComponent(q.id)}/ack`, { method: 'POST' }); }
        if (got.length) { broadcast({ type: 'abroad', kind: 'asks', n: got.length }); appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `${got.length} new Abroad enquir${got.length > 1 ? 'ies' : 'y'} arrived from the website` }); }
      } catch (e) { /* an older website without Abroad enquiries: nothing to collect */ }
    } catch (e) { const c2 = cfg(); c2.lastError = e.message; c2.lastSync = Date.now(); wj(CFG, c2); }
    finally { syncing = false; }
    tidy();
  }
  setInterval(sync, 60000); setTimeout(sync, 4000);
  // ---------------- the working day: it ends at 17:00 Kigali time (UTC+2, no summer time) ----------------
  // New applicants and Called only show people who applied since the last 17:00. Everyone before that is in Daily review, by the date they applied.
  const KGL = 2 * 36e5, DAY = 864e5;
  const cutoff = (t = Date.now()) => { let c = Math.floor((t + KGL) / DAY) * DAY - KGL + 17 * 36e5; if (c > t) c -= DAY; return c; };
  const kDay = t => new Date(t + KGL).toISOString().slice(0, 10);
  const applied = a => a.created || a.got;
  const isLive = (a, cut) => applied(a) >= cut && !a.archivedAt;
  const digits = v => String(v || '').replace(/\D/g, '');
  const samePerson = (x, y) => { const p1 = digits(x.phone).slice(-9), p2 = digits(y.phone).slice(-9), i1 = digits(x.idno), i2 = digits(y.idno);
    return (p1.length === 9 && p1 === p2) || (i1.length >= 10 && i1 === i2); };
  // time-bound housekeeping: reviewed people are saved by date when their day ends, photos go after 60 days, records after 180 days
  const posName = a => String((a.data && a.data.position) || a.title || 'Urgent job').trim();
  const posKey = a => posName(a).toLowerCase().replace(/\s+/g, ' ');
  function tidy() {
    let list = rj(APPS, []), ch = false; const now = Date.now(), cut = cutoff(now), p60 = now - 60 * 864e5, p180 = now - 180 * 864e5;
    for (const a of list) {
      if (a.status === 'done' && !a.archivedAt && applied(a) < cut) { a.archivedAt = now; ch = true; }          // 17:00 passed: saved to Daily review and Job data automatically
      if (a.status === 'done' && a.reviewedAt < p60 && (a.photos.length || Object.keys(a.docs || {}).length)) { a.photos.concat(Object.values(a.docs || {})).forEach(n => { try { fs.unlinkSync(path.join(PH, n)); } catch (e) {} }); a.photos = []; a.docs = {}; ch = true; }
    }
    const keep = list.filter(a => !(a.status === 'done' && a.reviewedAt < p180));
    if (keep.length !== list.length) { list = keep; ch = true; }
    if (ch) { wj(APPS, list); broadcast({ type: 'urgent', kind: 'apps' }); }
  }
  setInterval(tidy, 5 * 60000);
  function finish(p, b) {
    need(p, 'review');
    const key = String(b.key || '').toLowerCase().replace(/\s+/g, ' ');
    const list = rj(APPS, []), mine = list.filter(a => a.status === 'done' && !a.archivedAt && posKey(a) === key);
    if (!mine.length) throw err('Call at least one person in this position first.');
    const now = Date.now(); mine.forEach(a => { a.archivedAt = now; a.finishedBy = p.name; });
    wj(APPS, list);
    appendActivity({ t: now, by: p.name, uid: p.id, role: p.role, text: `finished reviewing "${posName(mine[0])}" -- ${mine.length} ${mine.length > 1 ? 'people' : 'person'} saved to Daily review and Urgent job data` });
    broadcast({ type: 'urgent', kind: 'apps' }); return { ok: true, n: mine.length };
  }

  // ---------------- posts (published from the Hub to the website) ----------------
  // Closed vacancies the website still keeps for 90 days: same permission as the live list (Post or Review, Admin has both). Read-only.
  async function archive(p, where) {
    const r = rights(p); if (!r.post && !r.review) need(p, 'post');
    const { posts } = await (await remote('/api/hub/posts?archive=1')).json();
    return { posts: posts.filter(x => !x.removed && x.expires <= Date.now() && inWhere(x, where)).sort((a, b) => b.expires - a.expires) };
  }
  async function posts(p, where) {
    const r = rights(p); if (!r.post && !r.review) need(p, 'post');
    const { posts, waiting } = await (await remote('/api/hub/posts')).json();
    const local = rj(APPS, []);
    return { posts: posts.filter(x => !x.removed && x.expires > Date.now() && inWhere(x, where)).map(x => ({ ...x, applied: local.filter(a => a.post === x.id).length + (waiting[x.id] || 0), live: !x.removed && x.expires > Date.now() })) };
  }
  async function publish(p, b) {
    need(p, 'post');
    const title = String(b.title || '').trim();
    if (title.length < 3) throw err('Give the job a short title, like "5 waiters for tonight".');
    const hours = Math.max(1, Math.min(24 * 30, Number(b.hours) || 0));
    const expires = b.until ? Date.parse(b.until) : Date.now() + hours * 36e5;
    if (!(expires > Date.now() + 10 * 6e4)) throw err('Choose when this post should end (at least 10 minutes from now).');
    let body;
    if (b.kind === 'card') {                                   // "Endover": a full job description shown as a liquid card
      const m = b.meta || {};
      if (!String(m.loc || '').trim()) throw err('Add where the job is.');
      if (Number(m.salMin) && Number(m.salMax) && Number(m.salMin) > Number(m.salMax)) throw err("The lowest pay can't be higher than the highest pay.");
      body = { kind: 'card', title, tpl: String(b.tpl || 'gen'), meta: m, expires, by: p.name, rules: rulesOf(b.rules), country: ctryOf(b.country || m.country) };
    } else {                                                   // classic: a flyer photo
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(b.image || ''));
      if (!m) throw err('Add the flyer or photo of the job.');
      const positions = (Array.isArray(b.positions) ? b.positions : String(b.positions || '').split('\n')).map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 12);
      body = { title, role: b.role, text: b.text, place: b.place, positions, expires, by: p.name, rules: rulesOf(b.rules), country: ctryOf(b.country), image: { mime: m[1], b64: m[2], w: b.w, h: b.h }, thumb: smallCopy(Buffer.from(m[2], 'base64')) || undefined };
    }
    const cap = parseInt(b.cap, 10) || 0; if (b.cap !== undefined && b.cap !== '' && (cap < 1 || cap > 500)) throw err('The applicant limit must be between 1 and 500.');
    if (cap) body.cap = cap;                                   // the website stops taking applications at this number
    const r = await remote('/api/hub/posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `published the urgent job "${title}" on the website${b.kind === 'card' ? ' (job card)' : ''}${cap ? ', limit ' + cap + ' applicants' : ''}${body.country !== 'RW' ? ' -- abroad, ' + body.country : ''} (ends ${new Date(expires).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })})` });
    broadcast({ type: 'urgent', kind: 'posts' });
    return j;
  }
  const ctryOf = c => /^[A-Za-z]{2}$/.test(String(c || '')) ? String(c).toUpperCase() : 'RW';   // Rwanda, or the country abroad (the website checks the list)
  const rulesOf = r => { r = r || {}; return { cv: !!r.cv, dip: !!r.dip, gender: ['f', 'm'].includes(r.gender) ? r.gender : 'any' }; };
  // change a live post: end time, title, pay, place, text, and what applicants must send
  async function editPost(p, b) {
    need(p, 'post');
    const id = String(b.id || ''); if (!id) throw err('Choose the post to change.');
    const body = {};
    if (b.title !== undefined) { body.title = String(b.title).trim().slice(0, 80); if (body.title.length < 3) throw err('Give the job a short title.'); }
    if (b.until) { body.expires = Date.parse(b.until); if (!(body.expires > Date.now() + 6e4)) throw err('Choose an end time in the future.'); }
    if (b.meta) { const m = b.meta; if (Number(m.salMin) && Number(m.salMax) && Number(m.salMin) > Number(m.salMax)) throw err("The lowest pay can\'t be higher than the highest pay."); body.meta = { salMin: Number(m.salMin) || 0, salMax: Number(m.salMax) || 0, loc: String(m.loc || ''), desc: String(m.desc || ''), ...(m.cur ? { cur: String(m.cur).toUpperCase().slice(0, 3) } : {}) }; }
    if (Array.isArray(b.photos)) {   // change the job's photos (up to 2, kept on our website); the rest of the job stays as it is
      const L = b.photos.map(String).filter(u => /^\/api\/media\/[a-z0-9]{6,40}$/.test(u)).slice(0, 2); if (!L.length) throw err('Choose at least one photo.');
      body.meta = { ...(body.meta || {}), photos: L, credit: (Array.isArray(b.credit) ? b.credit : []).map(x => String(x || '').slice(0, 60)).slice(0, 2) };
    }
    if (b.country !== undefined) body.country = ctryOf(b.country);
    if (b.place !== undefined) body.place = String(b.place); if (b.text !== undefined) body.text = String(b.text);
    if (b.rules) body.rules = rulesOf(b.rules);
    if (b.cap !== undefined) body.cap = Math.max(0, Math.min(500, parseInt(b.cap, 10) || 0));
    const r = await remote(`/api/hub/posts/${encodeURIComponent(id)}/edit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw err(j.error || "The website didn't accept the change.");
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `edited the urgent job "${body.title || id}" on the website${body.expires ? ' (now ends ' + new Date(body.expires).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) + ')' : ''}` });
    broadcast({ type: 'urgent', kind: 'posts' });
    return j;
  }
  // an applicant's CV or diploma: only people who review applicants, and every opening is logged
  function doc(p, id, k) {
    need(p, 'review');
    const a = rj(APPS, []).find(x => x.id === id), name = a && (a.docs || {})[k];
    if (!name) throw err("That document isn't available any more.", 404);
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `opened the ${k === 'cv' ? 'CV' : 'diploma'} of ${String(a.data.name || 'an applicant').slice(0, 60)} (urgent job)` });
    const ext = name.split('.').pop();
    return { file: path.join(PH, name), name: `${String(a.data.name || 'applicant').replace(/[^\w .-]/g, '').trim() || 'applicant'} ${k === 'cv' ? 'CV' : 'diploma'}.${ext}`, type: { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', png: 'image/png', webp: 'image/webp' }[ext] || 'image/jpeg' };
  }
  async function removePost(p, id) {
    need(p, 'post');
    await remote(`/api/hub/posts/${encodeURIComponent(id)}/remove`, { method: 'POST' });
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: 'took an urgent job off the website' });
    broadcast({ type: 'urgent', kind: 'posts' });
    return { ok: true };
  }

  // ---------------- applicants ----------------
  // only what the screen needs, never the whole archive at once:
  //   live -- since the last 17:00 (New applicants + Called); day -- one date in Daily review; data -- saved results (Job data)
  const light = a => ({ ...a, photos: a.photos.length, docs: Object.keys(a.docs || {}), day: kDay(applied(a)) });
  function apps(p, q = {}) {
    need(p, 'review'); tidy();
    const all = rj(APPS, []).filter(a => inWhere(a, q.where)), cut = cutoff(), scope = q.scope || 'live';
    let list;
    if (scope === 'day') { const d = /^\d{4}-\d{2}-\d{2}$/.test(q.d || '') ? q.d : kDay(cut - 1); list = all.filter(a => kDay(applied(a)) === d && !isLive(a, cut)); }
    else if (scope === 'data') list = all.filter(a => a.status === 'done' && a.archivedAt);
    else list = all.filter(a => isLive(a, cut));
    const days = {};                                          // the dates Daily review can open, with how many people each
    all.forEach(a => { if (isLive(a, cut)) return; const d = kDay(applied(a)), x = days[d] || (days[d] = { d, n: 0, waiting: 0, called: 0 }); x.n++; if (a.status === 'done') x.called++; else x.waiting++; });
    return { apps: list.sort((a, b) => applied(b) - applied(a)).map(light), cutoff: cut, next: cut + DAY, days: Object.values(days).sort((a, b) => a.d < b.d ? 1 : -1) };
  }
  function photo(p, id, n) {
    need(p, 'review');
    const a = rj(APPS, []).find(x => x.id === id), name = a && a.photos[Number(n)];
    if (!name) throw err("That photo isn't available any more.", 404);
    return { file: path.join(PH, name), type: name.endsWith('png') ? 'image/png' : name.endsWith('webp') ? 'image/webp' : 'image/jpeg' };
  }
  function outcome(p, b) {
    need(p, 'review');
    if (!OUTCOMES[b.outcome]) throw err('Choose what happened on the call.');
    const list = rj(APPS, []), a = list.find(x => x.id === b.id); if (!a) throw err("That candidate isn't in the list any more.", 404);
    Object.assign(a, { status: 'done', outcome: b.outcome, note: String(b.note || '').slice(0, 400), reviewer: p.name, reviewerId: p.id, reviewedAt: Date.now(), archivedAt: 0 });
    wj(APPS, list);
    appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `called ${a.data.name} about "${posName(a)}": ${OUTCOMES[b.outcome]}` });
    broadcast({ type: 'urgent', kind: 'apps' });
    return { ok: true };
  }
  function reopen(p, id) {
    need(p, 'review');
    const list = rj(APPS, []), a = list.find(x => x.id === id); if (!a) throw err('Not found.', 404);
    a.status = 'new'; a.reopenedBy = p.name; a.archivedAt = 0; wj(APPS, list); broadcast({ type: 'urgent', kind: 'apps' }); return { ok: true };
  }
  // Admin's decision (Nov 2026): the whole job journey runs in the Vacancy life cycle. The Urgent hiring room stays (nothing deleted),
  // but it is locked and blurred; the life cycle still opens its Post and Call steps here. Admin or IT can reopen it -- and it is logged.
  const ROOM = F('urgent-room.json');
  const room = () => Object.assign({ closed: true }, rj(ROOM, {}));
  function setRoom(p, closed, viaIT) {
    if (!viaIT) need(p, 'admin');
    const r = { closed: !!closed, by: (p && p.name) || 'IT', t: Date.now() }; wj(ROOM, r);
    appendActivity({ t: r.t, by: r.by, uid: (p && p.id) || '', role: (p && p.role) || 'it', text: closed ? 'locked the Urgent hiring room -- everything now runs in the Vacancy life cycle' : 'opened the Urgent hiring room again' });
    broadcast({ type: 'urgent', kind: 'room' }); return r;
  }
  function me(p) {
    const r = rights(p);
    // Include organisations permission from vflow
    let orgs = false;
    try {
      const vf = vflow ? vflow.rights(p) : { organisations: false };
      orgs = !!vf.organisations;
    } catch (e) {
      orgs = false;
    }
    const list = r.review ? rj(APPS, []) : [];
    const cut = cutoff(); const fresh = list.filter(a => a.status === 'new' && isLive(a, cut));
    return { ...r, organisations: orgs, newCount: fresh.filter(a => !isAbroad(a)).length, newAbroad: fresh.filter(isAbroad).length, asksNew: r.review ? rj(ASKS, []).filter(a => a.status !== 'done').length : 0, connection: (r.admin || r.post || r.review) ? cfgView() : null, outcomes: OUTCOMES, room: room() };
  }
  function report(p) {
    need(p, 'admin');
    const list = rj(APPS, []), day = 864e5, now = Date.now();
    const sum = arr => Object.fromEntries(Object.keys(OUTCOMES).map(k => [k, arr.filter(a => a.outcome === k).length]));
    const byPost = {}; list.forEach(a => { const k = a.title; (byPost[k] = byPost[k] || { title: k, applied: 0, called: 0, coming: 0 }); byPost[k].applied++; if (a.status === 'done') byPost[k].called++; if (a.outcome === 'coming') byPost[k].coming++; });
    const byRev = {}; list.filter(a => a.status === 'done').forEach(a => { byRev[a.reviewer] = (byRev[a.reviewer] || 0) + 1; });
    return {
      total: list.length, waiting: list.filter(a => a.status === 'new').length, called: list.filter(a => a.status === 'done').length,
      today: list.filter(a => a.got > now - day).length, week: list.filter(a => a.got > now - 7 * day).length,
      outcomes: sum(list), byPost: Object.values(byPost).sort((a, b) => b.applied - a.applied), byReviewer: byRev, labels: OUTCOMES
    };
  }
  // ---------------- Abroad enquiries: people who want work in a country abroad ----------------
  function asks(p) { need(p, 'review'); return { asks: rj(ASKS, []).sort((a, b) => b.created - a.created) } }
  const ASK_OUT = { called: 'Called -- waiting for a job there', noanswer: "Didn't answer", placed: 'Matched to a job abroad', notnow: 'Not interested now' };
  function askSet(p, b) {
    need(p, 'review'); const list = rj(ASKS, []), a = list.find(x => x.id === b.id); if (!a) throw err("That enquiry isn't in the list any more.", 404);
    if (b.reopen) Object.assign(a, { status: 'new', outcome: '', reviewer: '', reviewedAt: 0 });
    else { if (!ASK_OUT[b.outcome]) throw err('Choose what happened on the call.'); Object.assign(a, { status: 'done', outcome: b.outcome, note: String(b.note || '').slice(0, 400), reviewer: p.name, reviewedAt: Date.now() }); }
    wj(ASKS, list); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: b.reopen ? `moved the Abroad enquiry of ${a.name} back to New` : `called ${a.name} about work in ${a.country}: ${ASK_OUT[b.outcome]}` });
    broadcast({ type: 'abroad', kind: 'asks' }); return { ok: true };
  }
  function askDel(p, id) {
    need(p, 'admin'); const list = rj(ASKS, []), a = list.find(x => x.id === id); if (!a) throw err("That enquiry isn't in the list any more.", 404).
    wj(ASKS, list.filter(x => x.id !== id)); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `deleted the Abroad enquiry of ${a.name} (${a.country})` });
    broadcast({ type: 'abroad', kind: 'asks' }); return { ok: true };
  }

  // ---------------- Organisation polling & decisions (Employer & Partner review) ----------------
  // HMAC signing for decisions (approve/reject/suspend)
  async function orgDecision(p, b) {
    needOrgs(p); // Admin or staff with organisations grant can make decisions
    const c = cfg();
    if (!c.site || !c.token) throw err("The Hub isn't connected to the website yet.", 409);
    if (!c.signingSecret) throw err('Hub signing secret not configured.', 409);

    const { nonce, action, note, entity_id, entity_type } = b;
    if (!nonce || typeof nonce !== 'string' || nonce.length < 8 || nonce.length > 64) throw err('Invalid nonce.');
    if (!['approve', 'reject', 'suspend'].includes(action)) throw err('Invalid action.');
    const entityId = String(entity_id || '').trim().slice(0, 40);
    if (!entityId) throw err('Missing entity_id.');
    const entityType = entity_type === 'partner' ? 'partner' : 'employer';

    const now = Date.now();
    // Include staff info in the signed payload
    const bodyText = JSON.stringify({
      nonce,
      action,
      note,
      entity_id: entityId,
      entity_type: entityType,
      timestamp: now,
      staff_id: p.id,
      staff_name: p.name,
      staff_role: p.role
    });
    const signature = await hmacSign(c.signingSecret, now, bodyText);

    // Use the unified website endpoint
    const endpoint = '/api/hub/orgs/decision';
    try {
      const res = await fetch(c.site + endpoint, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + c.token,
          'X-Hub-Token': c.token,
          'X-Hub-Signature': signature,
          'X-Hub-Timestamp': String(now),
          'Content-Type': 'application/json'
        },
        body: bodyText,
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({ error: 'Decision failed' }));
        throw err(j.error || 'Decision failed', res.status);
      }
      appendActivity({ t: now, by: p.name, uid: p.id, role: p.role, text: `${action}d ${entityType} ${entityId} on website` });

      // Auto-trigger CRM sync when employer is approved
      if (entityType === 'employer' && action === 'approve') {
        try {
          await syncEmployerToCrm(p, entityId);
        } catch (syncErr) {
          // Log the sync error but don't fail the decision
          appendActivity({ t: Date.now(), by: 'System', uid: '', role: 'sys', text: `CRM auto-sync failed for employer ${entityId}: ${syncErr.message}` });
        }
      }

      return { ok: true };
    } catch (e) {
      if (e.code) throw e;
      throw err('Failed to send decision to website: ' + e.message, 502);
    }
  }

  // Automatic CRM sync when employer is approved (using stable deduplication key)
  async function syncEmployerToCrm(p, entityId) {
    needOrgs(p);
    const c = cfg();
    if (!c.site || !c.token) throw err("The Hub isn't connected to the website yet.", 409);
    if (!c.signingSecret) throw err('Hub signing secret not configured.', 409);

    // Fetch the employer details from website using the unified endpoint
    const now = Date.now();
    const nonce = crypto.randomBytes(16).toString('hex');
    const bodyText = JSON.stringify({ nonce, timestamp: now });
    const signature = await hmacSign(c.signingSecret, now, bodyText);

    try {
      const res = await fetch(c.site + '/api/hub/orgs?status=approved', {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + c.token,
          'X-Hub-Token': c.token,
          'X-Hub-Signature': signature,
          'X-Hub-Timestamp': String(now),
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw err('Failed to fetch approved employers', 502);
      const data = await res.json();
      const employers = (data.employers || []).map(e => ({ ...e, type: 'employer' }));

      // Find the specific employer that was just approved
      const employer = employers.find(e => e.id === entityId);
      if (!employer) return { ok: true, synced: false, reason: 'Employer not found in approved list' };

      // Sync to Hub CRM using stable deduplication key (normalized name)
      const clientsModule = require('./clients.js')({ DATA_DIR, subsMoney: m => 0, rightsOf: () => ({ rm: true, admin: true }), appendActivity, broadcast });
      // We'll create/update the CRM record using normalized name matching
      const norm = name => String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(ltd|limited|plc|sarl|sa|co|company|inc|group|the|rwanda|rw|kigali branch)\b/g, ' ').replace(/\s+/g, ' ').trim();
      const employerNorm = norm(employer.company || employer.name);

      // Check if employer already exists in CRM
      const crmList = clientsModule.list({ role: 'admin', name: 'Admin', id: 'admin' });
      let existing = crmList.list.find(c => norm(c.name) === employerNorm);

      if (existing) {
        // Update existing
        clientsModule.upsert({ role: 'admin', name: 'Admin', id: 'admin' }, {
          id: existing.id,
          name: employer.company || employer.name,
          sector: '',
          area: '',
          address: '',
          phone: employer.phone || '',
          email: employer.email || '',
          web: '',
          tin: '',
          about: 'Auto-synced from website approval',
          aka: [],
          contacts: [{ name: employer.contact || employer.name, role: '', phone: employer.phone || '', email: employer.email || '' }]
        });
        return { ok: true, synced: true, updated: true, employerId: existing.id };
      } else {
        // Create new
        const result = clientsModule.upsert({ role: 'admin', name: 'Admin', id: 'admin' }, {
          name: employer.company || employer.name,
          sector: '',
          area: '',
          address: '',
          phone: employer.phone || '',
          email: employer.email || '',
          web: '',
          tin: '',
          about: 'Auto-synced from website approval',
          aka: [],
          contacts: [{ name: employer.contact || employer.name, role: '', phone: employer.phone || '', email: employer.email || '' }]
        });
        return { ok: true, synced: true, created: true, employerId: result.id };
      }
    } catch (e) {
      if (e.code) throw e;
      throw err('CRM sync failed: ' + e.message, 502);
    }
  }
  return { room, setRoom, siteOf: () => cfg().site || '', setPowerHook, asks, askSet, askDel, rights, me, grantsView, setGrant, cfgView, setCfg, sync, posts, archive, publish, removePost, editPost, doc, apps, photo, outcome, reopen, finish, report, need, remote, needOrgs, hasOrgsPermission,
    allApps: () => rj(APPS, []), filePath: n => path.join(PH, path.basename(String(n))),
    pollOrganisations, orgDecision, syncEmployerToCrm };
};
