// Training & courses.
// Admin, IT and the Training & CV Coach keep the course list here; the Hub sends it to the website's Training page.
// People register there from their own account; every minute the Hub collects the registrations (the website then
// deletes its copy) and the front desk, reception, call center and the coach call them and mark the result.
const fs = require('fs'), path = require('path');

module.exports = function makeCourses({ DATA_DIR, urgent, appendActivity, broadcast }) {
  const F = n => path.join(DATA_DIR, n), C = F('courses.json'), R = F('course-regs.json');
  const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const wj = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(f + '.tmp', f); };
  const err = (m, code = 400) => Object.assign(new Error(m), { code });
  const EDIT = ['admin', 'it', 'trn'], SEE = ['admin', 'it', 'trn', 'front', 'rec', 'cc'];
  const FIELDS = ['hospitality', 'cleaning', 'security', 'driving', 'computer', 'office', 'sales', 'health', 'construction', 'beauty', 'languages', 'life-skills', 'other'];
  const STAT = ['new', 'called', 'noanswer', 'enrolled', 'no'];
  const can = (p, L, viaIT) => viaIT || (!!p && L.includes(p.role));
  const who = (p, viaIT) => (p && p.name) || (viaIT ? 'IT' : 'Someone');
  const s = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
  const lines = (v, n, max) => (Array.isArray(v) ? v : String(v || '').split('\n')).map(x => s(x, max)).filter(Boolean).slice(0, n);
  const slug = t => s(t, 60).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'course';

  const list = () => rj(C, []), regs = () => rj(R, []);
  // places left = places minus the people enrolled or still waiting to be called (a "no" frees the place)
  const taken = id => regs().filter(r => r.course === id && r.status !== 'no').length;
  const pub = c => ({ id: c.id, title: c.title, field: c.field, summary: c.summary, learn: c.learn, who: c.who, duration: c.duration, schedule: c.schedule, place: c.place,
    starts: c.starts, sessions: c.sessions, seats: c.seats || 0, left: c.seats ? Math.max(0, c.seats - taken(c.id)) : 0, fee: c.showFee ? c.fee : '', cert: c.cert,
    status: c.status === 'open' && c.seats && taken(c.id) >= c.seats ? 'full' : c.status, photo: c.photo || '' });
  let pushing = null, pushErr = '';
  async function push() {
    const L = list().filter(c => c.status !== 'closed').map(pub);
    try { await urgent.remote('/api/hub/courses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ courses: L }) }); pushErr = ''; }
    catch (e) { pushErr = e.message; }
    // what the office did with each registration (last 120 days), so the person sees it in My Elite → Journey
    const since = Date.now() - 120 * 864e5, S = regs().filter(r => (r.t || r.created || 0) >= since).map(r => ({ id: r.id, status: r.status, t: r.t || r.created }));
    if (S.length) try { await urgent.remote('/api/hub/course-status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: S }) }); } catch (e) {}
  }
  const pushSoon = () => { clearTimeout(pushing); pushing = setTimeout(push, 300); };

  function view(p, viaIT) {
    if (!can(p, SEE, viaIT)) throw err('Courses are for Admin, IT, the Training coach, the front desk, reception and the call center.', 403);
    return { courses: list().map(c => ({ ...c, taken: taken(c.id), left: c.seats ? Math.max(0, c.seats - taken(c.id)) : null })), canEdit: can(p, EDIT, viaIT), fields: FIELDS, website: pushErr };
  }
  function save(p, b, viaIT) {
    if (!can(p, EDIT, viaIT)) throw err('Only Admin, IT or the Training coach can change courses.', 403);
    const title = s(b.title, 80); if (title.length < 3) throw err('Give the course a name.');
    const starts = /^\d{4}-\d{2}-\d{2}$/.test(b.starts || '') ? b.starts : '';
    const seats = Math.max(0, Math.min(500, Math.round(Number(b.seats) || 0)));
    const L = list(); let c = b.id ? L.find(x => x.id === b.id) : null;
    if (b.id && !c) throw err('That course no longer exists.', 404);
    if (!c) { let id = slug(title), n = 2; while (L.some(x => x.id === id)) id = slug(title).slice(0, 29) + '-' + n++; c = { id, created: Date.now(), by: who(p, viaIT) }; L.push(c); }
    const before = { ...c };
    Object.assign(c, { title, field: FIELDS.includes(b.field) ? b.field : 'other', summary: s(b.summary, 300), learn: lines(b.learn, 8, 100), who: s(b.who, 160),
      duration: s(b.duration, 40), schedule: s(b.schedule, 80), place: s(b.place, 60), starts, sessions: lines(b.sessions, 4, 30), seats, fee: s(b.fee, 40), showFee: !!b.showFee,
      cert: s(b.cert, 80), status: ['open', 'soon', 'full', 'closed'].includes(b.status) ? b.status : 'open', photo: /^\/api\/media\/[A-Za-z0-9_-]{6,40}$/.test(b.photo || '') ? b.photo : '',
      t: Date.now(), editedBy: who(p, viaIT) });
    const ch = b.id ? diff(before, c) : [];
    if (b.id && !ch.length) { Object.assign(c, { t: before.t, editedBy: before.editedBy }); return { ok: true, course: c, changes: [] }; }   // nothing changed: nothing recorded
    c.history = [{ t: Date.now(), by: who(p, viaIT), what: b.id ? 'changed' : 'added', changes: ch }, ...(before.history || [])].slice(0, 100);
    wj(C, L); pushSoon(); broadcast({ type: 'courses' });
    appendActivity({ t: Date.now(), by: who(p, viaIT), uid: (p && p.id) || '', role: (p && p.role) || 'it', text: b.id ? `changed the course “${title}”: ${ch.map(x => `${x.label} ${x.from || '—'} → ${x.to || '—'}`).join('; ')}` : `added the course “${title}” (${c.status})` });
    return { ok: true, course: c };
  }
  // the fields people care about, in words
  const LABEL = { title: 'name', field: 'field', summary: 'description', learn: 'what they learn', who: 'who it is for', duration: 'length', schedule: 'days and hours', place: 'place', starts: 'start date', sessions: 'times', seats: 'places', fee: 'fee', showFee: 'fee on the website', cert: 'certificate', status: 'status', photo: 'photo' };
  const show = v => Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'shown' : 'hidden') : String(v == null ? '' : v);
  const diff = (a, b) => Object.keys(LABEL).filter(k => show(a[k]) !== show(b[k])).map(k => ({ f: k, label: LABEL[k], from: show(a[k]).slice(0, 120), to: show(b[k]).slice(0, 120) }));
  function remove(p, id, viaIT) {
    if (!can(p, EDIT, viaIT)) throw err('Only Admin, IT or the Training coach can change courses.', 403);
    const L = list(), c = L.find(x => x.id === id); if (!c) throw err('That course no longer exists.', 404);
    c.history = [{ t: Date.now(), by: who(p, viaIT), what: 'closed', changes: [{ f: 'status', label: 'status', from: c.status, to: 'closed' }] }, ...(c.history || [])].slice(0, 100);
    c.status = 'closed'; c.t = Date.now(); wj(C, L); pushSoon(); broadcast({ type: 'courses' });   // closed, never deleted: its registrations stay
    appendActivity({ t: Date.now(), by: who(p, viaIT), uid: (p && p.id) || '', role: (p && p.role) || 'it', text: `closed the course “${c.title}” (taken off the website; registrations kept)` });
    return { ok: true };
  }
  function regView(p, viaIT) {
    if (!can(p, SEE, viaIT)) throw err('Course registrations are for Admin, IT, the Training coach, the front desk, reception and the call center.', 403);
    return { regs: regs().slice().sort((a, b) => b.created - a.created), courses: list().map(c => ({ id: c.id, title: c.title })) };
  }
  function setReg(p, b, viaIT) {
    if (!can(p, SEE, viaIT)) throw err('Not allowed.', 403);
    const L = regs(), r = L.find(x => x.id === b.id); if (!r) throw err('That registration no longer exists.', 404);
    if (!STAT.includes(b.status)) throw err('Choose what happened.');
    if (r.status === b.status) return { ok: true };
    r.steps = [...(r.steps || [{ t: r.got || r.created, by: 'Website', status: 'new' }]), { t: Date.now(), by: who(p, viaIT), status: b.status }].slice(-50);
    r.status = b.status; r.note = s(b.note, 200) || r.note || ''; r.by = who(p, viaIT); r.t = Date.now(); wj(R, L); pushSoon(); broadcast({ type: 'courses' });
    appendActivity({ t: Date.now(), by: who(p, viaIT), uid: (p && p.id) || '', role: (p && p.role) || 'it', text: `marked ${r.name} (${r.title}) as ${b.status}` });
    return { ok: true };
  }
  // every minute: collect new registrations from the website, then tell it to delete its copy
  let pulling = false;
  async function pull() {
    if (pulling || fs.existsSync(F('moved.json'))) return; pulling = true;
    try {
      const { regs: got } = await (await urgent.remote('/api/hub/course-regs')).json(), L = regs(), ids = [];
      for (const x of got || []) { ids.push(x.id); if (L.some(y => y.id === x.id)) continue;
        L.push({ id: x.id, created: x.created, got: Date.now(), course: s(x.course, 40), title: s(x.title, 80), field: s(x.field, 40), session: s(x.session, 30), note: s(x.note, 200),
          name: s(x.name, 60), phone: s(x.phone, 20), lang: s(x.lang, 2), mid: s(x.mid, 40), status: 'new', steps: [{ t: x.created, by: 'Website', status: 'new' }] }); }
      if (ids.length) { wj(R, L); await urgent.remote('/api/hub/course-regs/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
        broadcast({ type: 'courses', kind: 'new', n: ids.length });
        appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `${ids.length} new course registration${ids.length > 1 ? 's' : ''} arrived from the website` });
        pushSoon(); }
    } catch (e) { /* not connected yet, or an older website: try again next minute */ }
    finally { pulling = false; }
  }
  const t1 = setInterval(pull, 60000), t2 = setTimeout(() => { pull(); if (list().length) push(); }, 5000); if (t1.unref) { t1.unref(); t2.unref(); }
  return { view, save, remove, regView, setReg, pull, push, newCount: () => regs().filter(r => r.status === 'new').length };
};
