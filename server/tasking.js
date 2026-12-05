// Tasking — Admin grants "Self tasking" to people; they give tasks to one person, several people or a whole position.
// Every task is a card for each person on it: they Approve it in My tasks, work on it (Tasking workspace, or Upcoming
// for interviews), then Submit it to Admin and the person who gave it. Three kinds of task:
//   · outside — work done outside the Hub (Cloudflare, emails, the website…): a checklist where every item needs proof,
//     plus a daily report. The Hub checks the proof by itself (links must open, files must be real and are counted).
//   · calls — a contact list (pasted, CSV or PDF): each person is marked with the Call Center's usual results.
//   · interview — the interviewer starts a session in Upcoming, adds recipients and marks them. At 18:00 the card moves
//     to Interview remarks (Rewind brings it back). With several interviewers, each final mark is the average of theirs.
// Nothing is deleted: a submitted or cancelled task stays as a record.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), https = require('https'), http = require('http');

module.exports = function ({ DATA_DIR, staffOf, appendActivity, broadcast, note }) {
  const F = path.join(DATA_DIR, 'tasking.json'), FD = path.join(DATA_DIR, 'task-files');
  const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const wj = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
  const err = (m, code = 400) => Object.assign(new Error(m), { code });
  const s = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const ml = (v, n) => String(v == null ? '' : v).replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim().slice(0, n);
  const rid = p => p + '-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const who = p => ({ id: p.id, name: p.name, role: p.role });
  const log = (p, text) => appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text });
  const ping = () => broadcast({ type: 'tasking' });
  const D = 864e5, K = 72e5;                                                    // Kigali is UTC+2
  const kDay = t => new Date((t || Date.now()) + K).toISOString().slice(0, 10);
  const at18 = t => { const d0 = Math.floor((t + K) / D) * D - K, c = d0 + 18 * 36e5; return t < c ? c : c + D; };
  const isAdmin = p => !!p && p.role === 'admin' && !String(p.name).includes('@');
  const load = () => { const d = rj(F, { grants: {}, tasks: [] }); d.grants = d.grants || {}; d.tasks = d.tasks || []; return d; };
  const save = d => wj(F, d);
  const KINDS = ['outside', 'calls', 'interview'];
  const PROOFS = ['link', 'file', 'number', 'tick'];
  const CALL_R = { coming: 'Coming on site', member: 'Already our member', 'not-available': 'Not available', 'not-interested': 'Not interested', 'no-answer': 'Didn’t pick up', wrong: 'Wrong number', emailed: 'Email sent' };

  const staff = () => (staffOf() || []).filter(x => !x.left && !x.suspended);
  const can = p => isAdmin(p) || !!(p && load().grants[p.id]);
  const hist = (t, p, text) => { t.hist = (t.hist || []).concat({ t: Date.now(), by: p.name, text }).slice(-300); };
  const find = (d, id) => { const t = d.tasks.find(x => x.id === id); if (!t) throw err('This task no longer exists.', 404); return t; };
  const myA = (t, p) => { const a = t.asg[p.id]; if (!a) throw err('This task isn’t given to you.', 403); return a; };
  const owner = (t, p) => isAdmin(p) || t.by.id === p.id;

  // ---------- the 18:00 rule for interview cards ----------
  function tick(d) {
    let ch = false; const now = Date.now();
    for (const t of d.tasks) if (t.kind === 'interview') for (const a of Object.values(t.asg)) {
      const I = a.int; if (a.st === 'working' && I && I.phase === 'up' && now >= at18(I.since || I.started || a.ok)) { I.phase = 'rem'; I.remT = now; ch = true; hist(t, { name: 'Hub' }, `${a.name}’s interview card went to Interview remarks at 18:00`); }
    }
    return ch;
  }
  const loadT = () => { const d = load(); if (tick(d)) save(d); return d; };
  setInterval(() => { try { const d = load(); if (tick(d)) { save(d); ping(); } } catch (e) {} }, 6e4).unref();

  // ---------- files (task attachments, proof and daily reports) ----------
  const sniff = b => { const h = b.slice(0, 8).toString('hex'); if (h.startsWith('25504446')) return 'application/pdf'; if (h.startsWith('89504e47')) return 'image/png'; if (h.startsWith('ffd8')) return 'image/jpeg';
    if (h.startsWith('52494646')) return 'image/webp'; if (h.startsWith('504b0304')) return 'application/zip'; if (!b.slice(0, 4000).includes(0)) return 'text/plain'; return ''; };
  function keep(f) {
    if (!f || typeof f.b64 !== 'string') return null;
    const buf = Buffer.from(f.b64, 'base64'); if (!buf.length) throw err('The file didn’t arrive. Try again.'); if (buf.length > 8e6) throw err('Each file must be under 8 MB.');
    const type = sniff(buf); if (!type) throw err('That file type isn’t accepted. Use PDF, a photo, CSV/text or an Office file.');
    const name = s(f.name, 80).replace(/[^\w.\- ()]/g, '_') || 'file', k = rid('F');
    fs.mkdirSync(FD, { recursive: true }); fs.writeFileSync(path.join(FD, k), buf);
    return { k, name, type: /\.(docx|xlsx|pptx)$/i.test(name) && type === 'application/zip' ? 'application/octet-stream' : type, size: buf.length };
  }
  const bufOf = k => fs.readFileSync(path.join(FD, String(k).replace(/[^\w-]/g, '')));
  async function textOf(f) {
    const b = bufOf(f.k);
    if (f.type === 'application/pdf') { try { const { getDocumentProxy, extractText } = await import('unpdf'); const { text } = await extractText(await getDocumentProxy(new Uint8Array(b)), { mergePages: true }); return Array.isArray(text) ? text.join('\n') : text; } catch (e) { return ''; } }
    return f.type === 'text/plain' ? b.toString('utf8') : '';
  }
  // contacts from a list: one per line (name, phone, email in any order)
  const PH = /(?:\+?250|0)?\s?7[2389](?:[\s-]?\d){7}/, EM = /[^\s@,;<>()]+@[^\s@,;<>()]+\.[a-z]{2,}/i;
  function contactsIn(text) {
    const out = [], seen = new Set();
    for (const line of String(text || '').split(/\n+/)) {
      const ph = (line.match(PH) || [''])[0].replace(/[\s-]/g, ''), em = (line.match(EM) || [''])[0].toLowerCase();
      if (!ph && !em) continue; const key = ph ? ph.slice(-9) : em; if (seen.has(key)) continue; seen.add(key);
      const name = s(line.replace(PH, ' ').replace(EM, ' ').replace(/[,;|\t"]+/g, ' ').replace(/^\s*\d+[.)]?\s+/, ''), 60);
      out.push({ k: 'C' + out.length.toString(36), name, phone: ph, email: em });
      if (out.length >= 2000) break;
    }
    return out;
  }
  const countIn = text => contactsIn(text).length;

  // ---------- the automatic check of proof (no person checks it: the Hub only trusts what it can test) ----------
  function reach(u) {
    return new Promise(res => {
      let url; try { url = new URL(u); } catch (e) { return res({ ok: false, why: 'This isn’t a web address.' }); }
      if (!/^https?:$/.test(url.protocol)) return res({ ok: false, why: 'The link must start with https://' });
      const priv = ip => /^(127\.|10\.|192\.168\.|0\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe80|::ffff:(127|10|192\.168)\.)/i.test(ip);
      require('dns').lookup(url.hostname, { all: true }, (e, L) => {
      if (e || !L || !L.length) return res({ ok: false, why: 'The link’s website couldn’t be found.' });
      if (L.some(x => priv(x.address))) return res({ ok: false, why: 'A private address can’t be checked.' });
      const r = (url.protocol === 'https:' ? https : http).request(url, { method: 'GET', timeout: 8000, lookup: (h, o, cb) => o && o.all ? cb(null, L) : cb(null, L[0].address, L[0].family), headers: { 'User-Agent': 'ElitejobsHub-TaskCheck/1' } }, x => { x.resume(); res(x.statusCode < 400 ? { ok: true, why: `The link opens (${x.statusCode}).` } : { ok: false, why: `The link answers ${x.statusCode}: it doesn’t open.` }); });
      r.on('timeout', () => { r.destroy(); res({ ok: false, why: 'The link didn’t answer within 8 seconds.' }); }); r.on('error', () => res({ ok: false, why: 'The link couldn’t be reached.' })); r.end();
      });
    });
  }
  async function checkProof(it, pr) {
    if (it.proof === 'tick') return { ok: true, part: 0.5, why: 'Ticked without proof: counts as half.' };
    if (it.proof === 'link') { const c = await reach(pr.v); return { ...c, part: c.ok ? 1 : 0 }; }
    if (it.proof === 'file') { if (!pr.file) return { ok: false, part: 0, why: 'No file uploaded.' }; return { ok: true, part: 1, why: `${pr.file.name} is a real ${pr.file.type.split('/')[1] || 'file'} (${Math.max(1, Math.round(pr.file.size / 1024))} KB).` }; }
    if (it.proof === 'number') {
      const target = it.target || 0, said = Math.max(0, Number(pr.v) || 0);
      if (pr.file) { const n = countIn(await textOf(pr.file)); if (n) { const part = target ? Math.min(1, n / target) : 1; return { ok: part >= 1, part, why: `The Hub counted ${n} contact${n === 1 ? '' : 's'} in ${pr.file.name}${target ? ` (target ${target})` : ''}.${said && said !== n ? ` You wrote ${said}.` : ''}` }; } }
      const part = target ? Math.min(1, said / target) * 0.5 : 0.5;
      return { ok: false, part, why: `No list the Hub could count${pr.file ? ' in the file' : ''}: ${said}${target ? '/' + target : ''} is only your word, so it counts half. Upload the list (CSV, text or PDF) to prove it.` };
    }
    return { ok: false, part: 0, why: '' };
  }

  // ---------- how far each person is (worked out by the Hub, never typed in) ----------
  function progress(t, a) {
    if (t.kind === 'calls') { const n = t.contacts.length, m = Object.keys(a.calls || {}).length; return { pct: n ? Math.round(m / n * 100) : 0, line: `${m} of ${n} contacts marked` }; }
    if (t.kind === 'interview') { const R = (a.int && a.int.recs) || [], dn = R.filter(r => r.s20 != null).length; return { pct: R.length ? Math.round(dn / R.length * 100) : 0, line: a.int ? `${dn} of ${R.length} recipient${R.length === 1 ? '' : 's'} marked` : 'Not started' }; }
    const I = t.items, P = a.proofs || {}, got = I.reduce((n, it) => n + ((P[it.k] && P[it.k].check && P[it.k].check.part) || 0), 0);
    const days = a.ok ? Math.max(1, Math.round(((a.sub || Date.now()) - a.ok) / D + 0.5)) : 1, rep = new Set((a.reports || []).map(r => r.day)).size;
    const items = I.length ? got / I.length : 1, cover = Math.min(1, rep / days);
    return { pct: Math.round((items * 0.8 + cover * 0.2) * 100), line: `${I.filter(it => P[it.k] && P[it.k].check && P[it.k].check.part >= 1).length} of ${I.length} items proven · daily reports ${rep} of ${days} day${days === 1 ? '' : 's'}` };
  }
  // interview: every recipient across all interviewers on the task, with each mark and the average
  const keyOf = r => (r.phone || '').replace(/\D/g, '').slice(-9) || s(r.name, 60).toLowerCase();
  function finals(t) {
    const M = new Map();
    for (const a of Object.values(t.asg)) for (const r of ((a.int && a.int.recs) || [])) if (r.s20 != null) {
      const k = keyOf(r); if (!M.has(k)) M.set(k, { name: r.name, phone: r.phone, email: r.email, position: a.int.position, date: a.int.date, marks: [] });
      M.get(k).marks.push({ by: a.int.interviewer || a.name, s20: r.s20, topic: r.topic });
    }
    return [...M.values()].map(x => { const f = Math.round(x.marks.reduce((n, m) => n + m.s20, 0) / x.marks.length * 10) / 10;
      const day = new Date(x.date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
      return { ...x, final: f, ref: `${x.name} · ${day} · ${x.position} · ${x.marks.map(m => `${m.by} ${m.s20}/20`).join(', ')} · final ${f}/20` }; }).sort((a, b) => b.final - a.final);
  }

  // ---------- what one person sees ----------
  const pub = f => f && { k: f.k, name: f.name, type: f.type, size: f.size };
  function cardFor(t, a) {
    return { id: t.id, title: t.title, detail: t.detail, kind: t.kind, by: t.by, created: t.created, due: t.due, files: t.files.map(pub), items: t.items, contacts: t.kind === 'calls' ? t.contacts : undefined,
      position: t.position, asked: t.asked || null, cancelled: t.cancelled || null,
      me: { st: a.st, ok: a.ok || null, sub: a.sub || null, reports: (a.reports || []).map(r => ({ ...r, file: pub(r.file) })), proofs: Object.fromEntries(Object.entries(a.proofs || {}).map(([k, v]) => [k, { ...v, file: pub(v.file) }])), calls: a.calls || {}, int: a.int || null, ...progress(t, a) },
      finals: t.kind === 'interview' && a.st === 'submitted' ? finals(t) : undefined };
  }
  function ownerView(t) {
    return { id: t.id, title: t.title, detail: t.detail, kind: t.kind, by: t.by, created: t.created, due: t.due, files: t.files.map(pub), items: t.items, position: t.position, targets: t.targets,
      contacts: t.kind === 'calls' ? t.contacts.length : undefined, asked: t.asked || null, cancelled: t.cancelled || null, hist: (t.hist || []).slice(-40),
      people: Object.values(t.asg).map(a => ({ uid: a.uid, name: a.name, role: a.role, st: a.st, ok: a.ok || null, sub: a.sub || null, ...progress(t, a),
        reports: (a.reports || []).map(r => ({ ...r, file: pub(r.file) })), proofs: Object.fromEntries(Object.entries(a.proofs || {}).map(([k, v]) => [k, { ...v, file: pub(v.file) }])),
        calls: t.kind === 'calls' ? Object.entries(a.calls || {}).reduce((m, [, v]) => (m[v.r] = (m[v.r] || 0) + 1, m), {}) : undefined,
        int: a.int ? { position: a.int.position, date: a.int.date, interviewer: a.int.interviewer, phase: a.int.phase, recs: a.int.recs.length } : null })),
      finals: t.kind === 'interview' ? finals(t) : undefined };
  }
  function me(p) {
    const d = loadT(), mine = d.tasks.filter(t => t.asg[p.id] && !t.cancelled), gave = d.tasks.filter(t => t.by.id === p.id || (isAdmin(p) && t.by.id !== p.id));
    return { can: can(p), admin: isAdmin(p), callR: CALL_R,
      people: can(p) ? staff().filter(x => x.id !== p.id && (isAdmin(p) || x.role !== 'admin')).map(x => ({ id: x.id, name: x.name, role: x.role })) : [],
      tasks: mine.map(t => cardFor(t, t.asg[p.id])).sort((a, b) => b.created - a.created),
      given: gave.slice().sort((a, b) => b.created - a.created).slice(0, 200).map(ownerView),
      newCount: mine.filter(t => t.asg[p.id].st === 'new').length };
  }

  // ---------- Admin: who may give tasks ----------
  function access(p) {
    if (!isAdmin(p)) throw err('Only Admin can choose who gives tasks.', 403);
    const g = load().grants; return { people: staff().filter(x => x.role !== 'admin').map(x => ({ id: x.id, name: x.name, role: x.role, on: !!g[x.id], by: g[x.id] ? g[x.id].by : '', t: g[x.id] ? g[x.id].t : null })) };
  }
  function grant(p, b) {
    if (!isAdmin(p)) throw err('Only Admin can choose who gives tasks.', 403);
    const d = load(), x = staff().find(y => y.id === b.uid); if (!x) throw err('That person isn’t in the Hub.', 404);
    if (b.on) d.grants[x.id] = { by: p.name, t: Date.now() }; else delete d.grants[x.id];
    save(d); log(p, `${b.on ? 'gave' : 'took'} Self tasking ${b.on ? 'to' : 'from'} ${x.name}`); note('u:' + x.id, b.on ? '✅ Admin gave you Self tasking: you can now give tasks to colleagues.' : 'Self tasking was taken back by Admin.'); ping();
    return { ok: true };
  }

  // ---------- giving a task ----------
  async function create(p, b) {
    if (!can(p)) throw err('Admin hasn’t given you Self tasking.', 403);
    const kind = KINDS.includes(b.kind) ? b.kind : 'outside', title = s(b.title, 100); if (title.length < 4) throw err('Write what the task is, in a few words.');
    const S = staff(), roles = [...new Set((Array.isArray(b.roles) ? b.roles : []).map(String))].filter(r => r !== 'admin' || isAdmin(p));
    const ids = new Set((Array.isArray(b.people) ? b.people : []).map(String));
    S.forEach(x => { if (roles.includes(x.role)) ids.add(x.id); });
    ids.delete(p.id);
    const to = S.filter(x => ids.has(x.id) && (isAdmin(p) || x.role !== 'admin'));
    if (!to.length) throw err('Choose who does it: a person or a whole position (only Admin can give tasks to Admin).');
    const files = (Array.isArray(b.files) ? b.files : []).slice(0, 6).map(keep).filter(Boolean);
    const t = { id: rid('TK'), kind, title, detail: ml(b.detail, 3000), by: who(p), created: Date.now(), due: /^\d{4}-\d{2}-\d{2}$/.test(b.due) ? b.due : '', files, items: [], contacts: [],
      targets: { roles, people: to.filter(x => !roles.includes(x.role)).map(x => x.name) }, asg: {}, hist: [] };
    if (kind === 'outside') {
      t.items = (Array.isArray(b.items) ? b.items : []).slice(0, 20).map((it, i) => ({ k: 'I' + i, text: s(it.text, 160), proof: PROOFS.includes(it.proof) ? it.proof : 'file', target: it.proof === 'number' ? Math.max(1, Math.min(1e6, parseInt(it.target, 10) || 0)) : 0 })).filter(it => it.text.length >= 3);
      if (!t.items.length) throw err('Add at least one checklist item: what must be done, and the proof it needs.');
      if (t.items.some(it => it.proof === 'number' && !it.target)) throw err('A “number” item needs its target, for example 500.');
    }
    if (kind === 'calls') {
      let text = ml(b.list, 200000); for (const f of files) text += '\n' + await textOf(f);
      t.contacts = contactsIn(text); if (!t.contacts.length) throw err('No phone number or email found. Paste the list, or attach it as CSV, text or PDF.');
    }
    if (kind === 'interview') { t.position = s(b.position, 80); if (t.position.length < 2) throw err('Write the position the interviews are for.'); }
    to.forEach(x => { t.asg[x.id] = { uid: x.id, name: x.name, role: x.role, st: 'new' }; });
    hist(t, p, `gave “${title}” to ${to.map(x => x.name).join(', ')}`);
    const d = load(); d.tasks.unshift(t); save(d);
    to.forEach(x => note('u:' + x.id, `📌 New task from ${p.name}: ${title}. Approve it in My tasks.`));
    log(p, `gave the task “${title}” to ${to.length} ${to.length === 1 ? 'person' : 'people'}${roles.length ? ' (' + roles.join(', ') + ')' : ''}`); ping();
    return { ok: true, id: t.id, n: to.length, contacts: t.contacts.length };
  }

  // ---------- the person working on it ----------
  function accept(p, id) {
    const d = loadT(), t = find(d, id), a = myA(t, p); if (t.cancelled) throw err('This task was cancelled.', 409);
    if (a.st !== 'new') return { ok: true };
    a.st = 'working'; a.ok = Date.now(); hist(t, p, 'approved it and started'); save(d);
    log(p, `approved the task “${t.title}”`); ping(); return { ok: true, goes: t.kind === 'interview' ? 'upcoming' : 'workspace' };
  }
  const working = (t, a) => { if (t.cancelled) throw err('This task was cancelled.', 409); if (a.st === 'new') throw err('Approve the task first, in My tasks.', 409); if (a.st === 'submitted') throw err('You already submitted this task.', 409); };
  function report(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = myA(t, p); working(t, a);
    const text = ml(b.text, 4000), file = keep(b.file); if (text.length < 10 && !file) throw err('Write what you did today (at least a sentence), or upload your report.');
    a.reports = (a.reports || []).concat({ day: kDay(), t: Date.now(), text, file }).slice(-120);
    hist(t, p, 'added the daily report'); save(d); log(p, `sent the daily report for “${t.title}”`); ping(); return { ok: true, ...progress(t, a) };
  }
  async function proof(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = myA(t, p); working(t, a);
    const it = t.items.find(x => x.k === b.k); if (!it) throw err('That item isn’t on this task.', 404);
    const pr = { v: s(b.v, 400), file: keep(b.file) || null, t: Date.now() };
    if (it.proof === 'link' && !pr.v) throw err('Paste the link that shows it is done.');
    if (it.proof === 'file' && !pr.file) throw err('Upload the file that shows it is done.');
    if (it.proof === 'number' && !pr.v && !pr.file) throw err('Write how many, and upload the list that proves it.');
    pr.check = await checkProof(it, pr);
    const d2 = loadT(), t2 = find(d2, t.id), a2 = myA(t2, p); working(t2, a2);
    a2.proofs = a2.proofs || {}; a2.proofs[it.k] = pr; hist(t2, p, `added proof for “${it.text}”: ${pr.check.why}`); save(d2); ping();
    return { ok: true, check: pr.check, ...progress(t2, a2) };
  }
  function call(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = myA(t, p); working(t, a);
    if (t.kind !== 'calls') throw err('This task has no contact list.', 409);
    const c = t.contacts.find(x => x.k === b.k); if (!c) throw err('That contact isn’t on the list.', 404);
    a.calls = a.calls || {};
    if (!b.r) delete a.calls[c.k]; else { if (!CALL_R[b.r]) throw err('Choose what happened.'); a.calls[c.k] = { r: b.r, t: Date.now(), note: s(b.note, 160) }; }
    save(d); ping(); return { ok: true, ...progress(t, a) };
  }
  // interviews (Upcoming → Interview remarks at 18:00 → Rewind)
  const intOf = (t, p) => { if (t.kind !== 'interview') throw err('This isn’t an interview task.', 409); const a = myA(t, p); working(t, a); return a; };
  function intStart(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = intOf(t, p);
    const position = s(b.position, 80) || t.position, date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : kDay(), interviewer = s(b.interviewer, 60) || p.name;
    if (a.int) { Object.assign(a.int, { position, date, interviewer }); } else a.int = { position, date, interviewer, started: Date.now(), since: Date.now(), phase: 'up', recs: [] };
    hist(t, p, `started the interview session (${position}, ${date}, ${interviewer})`); save(d); log(p, `started interviews for ${position} (task “${t.title}”)`); ping(); return { ok: true };
  }
  const upOnly = a => { if (!a.int) throw err('Press Interview and Start first.', 409); if (a.int.phase !== 'up') throw err('This card is in Interview remarks. Rewind it to Upcoming to continue.', 409); };
  function intAdd(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = intOf(t, p); upOnly(a);
    const name = s(b.name, 60), phone = s(b.phone, 20), email = s(b.email, 100).toLowerCase();
    if (name.length < 3) throw err('Write the recipient’s full name.');
    if (phone && !/^[+0-9 ()-]{9,16}$/.test(phone)) throw err('Check the phone number, for example 0788 123 456.');
    if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw err('Check the email address, or leave it empty.');
    if (a.int.recs.some(r => keyOf(r) === keyOf({ name, phone }))) throw err(`${name} is already on your card.`, 409);
    if (a.int.recs.length >= 300) throw err('This card is full.', 409);
    a.int.recs.push({ k: 'R' + Date.now().toString(36), name, phone, email, lives: s(b.lives, 80), gender: ['f', 'm'].includes(b.gender) ? b.gender : '', t: Date.now() });
    save(d); ping(); return { ok: true, k: a.int.recs[a.int.recs.length - 1].k };
  }
  function intMark(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = intOf(t, p); upOnly(a);
    const r = a.int.recs.find(x => x.k === b.k); if (!r) throw err('That recipient isn’t on your card.', 404);
    const sc = (Array.isArray(b.scores) ? b.scores : []).map(Number);
    if (sc.length < 1 || sc.length > 20) throw err('Mark between 1 and 20 questions.');
    if (sc.some(x => !(x >= 0 && x <= 5) || Math.round(x * 2) !== x * 2)) throw err('Each question is marked from 0 to 5 (halves allowed).');
    Object.assign(r, { topic: s(b.topic, 120), remark: ml(b.remark, 600), scores: sc, s20: Math.round(sc.reduce((n, x) => n + x, 0) / (sc.length * 5) * 200) / 10, done: Date.now() });
    hist(t, p, `marked ${r.name}: ${r.s20}/20`); save(d); log(p, `marked ${r.name} for ${a.int.position}: ${r.s20}/20`); ping(); return { ok: true, s20: r.s20 };
  }
  function intRemove(p, b) {
    const d = loadT(), t = find(d, String(b.id || '')), a = intOf(t, p); upOnly(a);
    const r = a.int.recs.find(x => x.k === b.k); if (!r) throw err('That recipient isn’t on your card.', 404); if (r.s20 != null) throw err('A marked recipient stays on the card.', 409);
    a.int.recs = a.int.recs.filter(x => x !== r); save(d); ping(); return { ok: true };
  }
  function intFinish(p, id) {
    const d = loadT(), t = find(d, id), a = intOf(t, p); upOnly(a);
    a.int.phase = 'rem'; a.int.remT = Date.now(); hist(t, p, 'finished the session: the card went to Interview remarks'); save(d); ping(); return { ok: true };
  }
  function intRewind(p, id) {
    const d = loadT(), t = find(d, id), a = intOf(t, p); if (!a.int || a.int.phase !== 'rem') throw err('Only a card in Interview remarks can be rewound.', 409);
    a.int.phase = 'up'; a.int.since = Date.now(); hist(t, p, 'rewound the card to Upcoming to continue'); save(d); log(p, `rewound the interview card “${t.title}” to Upcoming`); ping(); return { ok: true };
  }
  function submit(p, id) {
    const d = loadT(), t = find(d, id), a = myA(t, p); working(t, a);
    const pr = progress(t, a);
    if (t.kind === 'interview' && !(a.int && a.int.recs.some(r => r.s20 != null))) throw err('Mark at least one recipient before you submit.', 409);
    if (t.kind === 'outside' && !Object.keys(a.proofs || {}).length && !(a.reports || []).length) throw err('Add proof or a daily report before you submit.', 409);
    a.st = 'submitted'; a.sub = Date.now(); a.final = pr;
    hist(t, p, `submitted it: ${pr.pct}% (${pr.line})`); save(d);
    const txt = `📤 ${p.name} submitted “${t.title}”: ${pr.pct}% by the Hub’s check (${pr.line}).`;
    note('u:' + t.by.id, txt); if (t.by.role !== 'admin') note('admin', txt);
    if (t.kind === 'interview' && Object.values(t.asg).every(x => x.st === 'submitted')) note('u:' + t.by.id, `🏁 Every interviewer submitted “${t.title}”: the final marks are ready in Self tasking.`);
    log(p, `submitted the task “${t.title}” (${pr.pct}%)`); ping(); return { ok: true, ...pr };
  }

  // ---------- the person who gave it ----------
  function ask(p, id) {
    const d = loadT(), t = find(d, id); if (!owner(t, p)) throw err('Only the person who gave this task, or Admin, can do this.', 403);
    t.asked = { by: p.name, t: Date.now() }; hist(t, p, 'asked everyone to submit for review'); save(d);
    Object.values(t.asg).filter(a => a.st === 'working').forEach(a => note('u:' + a.uid, `⏰ ${p.name} asks you to submit “${t.title}” for review.`));
    ping(); return { ok: true };
  }
  function cancel(p, id) {
    const d = loadT(), t = find(d, id); if (!owner(t, p)) throw err('Only the person who gave this task, or Admin, can cancel it.', 403);
    if (t.cancelled) return { ok: true };
    t.cancelled = { by: p.name, t: Date.now() }; hist(t, p, 'cancelled it (kept as a record)'); save(d);
    Object.values(t.asg).filter(a => a.st !== 'submitted').forEach(a => note('u:' + a.uid, `Task cancelled by ${p.name}: ${t.title}`));
    log(p, `cancelled the task “${t.title}”`); ping(); return { ok: true };
  }
  function file(p, id, k) {
    const t = load().tasks.find(x => x.id === id); if (!t) throw err('Not found', 404);
    if (!(t.asg[p.id] || owner(t, p))) throw err('Not allowed', 403);
    const all = [...t.files, ...Object.values(t.asg).flatMap(a => [...(a.reports || []).map(r => r.file), ...Object.values(a.proofs || {}).map(v => v.file)])].filter(Boolean);
    const f = all.find(x => x.k === k); if (!f) throw err('Not found', 404);
    return { path: path.join(FD, f.k), name: f.name, type: f.type };
  }
  // for the daily/weekly report: the person's work arranged by task (boss, Dec 2026)
  function reportFor(uid, from, to) {
    const d = loadT(), out = [];
    for (const t of d.tasks) { const a = t.asg[uid]; if (!a || t.cancelled && (t.cancelled.t < from)) continue;
      if ((a.ok || t.created) > to || (a.sub && a.sub < from)) continue;
      const pr = progress(t, a), reps = (a.reports || []).filter(r => r.t >= from && r.t <= to), proofs = Object.values(a.proofs || {}).filter(x => x.t >= from && x.t <= to).length;
      const calls = t.kind === 'calls' ? Object.values(a.calls || {}).filter(x => x.t >= from && x.t <= to).length : 0;
      const marked = t.kind === 'interview' && a.int ? a.int.recs.filter(r => r.done >= from && r.done <= to).length : 0;
      out.push({ __tk: true, title: t.title, by: t.by.name, kind: t.kind, st: a.st, pct: pr.pct, line: pr.line, reps: reps.map(r => r.text).filter(Boolean), proofs, calls, marked, due: t.due });
    }
    return out;
  }
  function reportText(L) {
    if (!L.length) return '';
    const K = { outside: 'outside the Hub', calls: 'calls', interview: 'interviews' }, S = { new: 'not approved yet', working: 'in progress', submitted: 'submitted' };
    return '\nTASKS (Tasking)\n' + L.map((x, i) => `${i + 1}. ${x.title} — from ${x.by}, ${K[x.kind]}, ${S[x.st]}${x.due ? ', due ' + x.due : ''}\n   Checked by the Hub: ${x.pct}% (${x.line})` +
      (x.calls ? `\n   Contacts marked in this period: ${x.calls}` : '') + (x.marked ? `\n   Recipients marked in this period: ${x.marked}` : '') + (x.proofs ? `\n   Proof added in this period: ${x.proofs}` : '') +
      (x.reps.length ? x.reps.map(r => `\n   Report: ${r}`).join('') : '')).join('\n');
  }
  const newCount = p => { try { return load().tasks.filter(t => !t.cancelled && t.asg[p.id] && t.asg[p.id].st === 'new').length; } catch (e) { return 0; } };

  return { reportFor, reportText, me, access, grant, create, accept, report, proof, call, intStart, intAdd, intMark, intRemove, intFinish, intRewind, submit, ask, cancel, file, newCount, _t: { contactsIn, at18, checkProof, finals, progress } };
};
