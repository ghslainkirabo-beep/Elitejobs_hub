// Applications — one place to manage every job application (urgent and open jobs) through one cycle:
//   Submitted → Reviewing → Shortlisted (or Rejected) → Interview → Offered → Hired      · Rejected · Withdrawn
// The status starts from what already happened in the other rooms (the Call Center's call, the Vacancy life cycle's
// interviews and decisions) and the office can move it on here. The applicant sees the same status in My Elite, can
// withdraw, can ask once for a second look after a rejection (an appeal), and sees their interview result once shared.
const fs = require('fs'), path = require('path');

module.exports = function ({ DATA_DIR, urgent, rightsOf, appendActivity, broadcast }) {
  const F = n => path.join(DATA_DIR, n), ST = F('app-status.json'), SENT = F('app-status-sent.json');
  const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const wj = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
  const err = (m, code = 400) => Object.assign(new Error(m), { code });
  const s = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const realAdmin = p => !!(p && p.role === 'admin' && !String(p.name).includes('@'));
  const ping = () => broadcast({ type: 'apps' });
  const STS = ['submitted', 'reviewing', 'shortlisted', 'interview', 'offered', 'hired', 'rejected', 'withdrawn'];
  const LABEL = { submitted: 'Submitted', reviewing: 'Reviewing', shortlisted: 'Shortlisted', interview: 'Interview', offered: 'Offered', hired: 'Hired', rejected: 'Rejected', withdrawn: 'Withdrawn' };
  const ORDER = { submitted: 0, reviewing: 1, shortlisted: 2, interview: 3, offered: 4, hired: 5 };
  const END = new Set(['hired', 'rejected', 'withdrawn']);
  // where each status may go next (the office's buttons)
  const NEXT = { submitted: ['reviewing', 'rejected'], reviewing: ['shortlisted', 'rejected'], shortlisted: ['interview', 'rejected'], interview: ['offered', 'rejected'], offered: ['hired', 'rejected'], hired: [], rejected: ['reviewing'], withdrawn: ['reviewing'] };

  function may(p) { if (!p) return false; if (realAdmin(p) || ['hr', 'rcm', 'recr', 'int', 'front', 'rec', 'cc'].includes(p.role)) return true; const R = rightsOf(p) || {}; return !!(R.admin || R.hr || R.rm || R.int || R.cc || R.start); }
  const need = p => { if (!may(p)) throw err('Applications are for Admin, HR, the recruitment team, the interviewers and the front office.', 403); };

  // ---------- what already happened in the other rooms ----------
  function autoOf(kind, a, cand) {
    if (cand) {
      if (cand.served) return cand.served.v ? 'hired' : 'rejected';
      if (cand.push) return cand.push.qualified ? 'offered' : 'rejected';
      return 'interview';
    }
    const o = a.outcome;
    if (kind === 'urgent') { if (a.status === 'done') return o === 'coming' ? 'shortlisted' : o === 'no-answer' ? 'reviewing' : ['not-interested', 'not-available'].includes(o) ? 'withdrawn' : 'rejected'; if (a.status === 'calling' || a.claimed) return 'reviewing'; return 'submitted'; }
    if (a.status === 'called') return ['coming', 'tomorrow', 'later'].includes(o) ? 'shortlisted' : o === 'no-answer' ? 'reviewing' : ['not-interested', 'not-available'].includes(o) ? 'withdrawn' : 'rejected';
    if (a.status === 'sms') return 'reviewing';
    return 'submitted';
  }
  const nameOf = d => s(d.name || [d.first, d.last].filter(Boolean).join(' ') || d.fullname, 60) || '—';
  function all() {
    const cands = {}; for (const v of rj(F('vflow.json'), { vacs: [] }).vacs || []) for (const c of Object.values((v.int && v.int.cands) || {})) if (c.app) cands[c.app] = c;
    const S = rj(ST, {}), out = [];
    const one = (kind, id, ref, x, d, title) => {
      const auto = autoOf(kind, x, cands[id]), m = S[id] || {}, man = m.st;
      // the office's own choice wins; the other rooms only move it further on (never back)
      const st = !man ? auto : END.has(man) || END.has(auto) ? man : ORDER[auto] > ORDER[man] ? auto : man;
      const c = cands[id], res = m.result || (c && c.final != null ? { s20: c.final, note: '', auto: true } : null);
      out.push({ id, ref, kind, title: s(title, 80), name: nameOf(d), phone: s(d.phone, 20), email: s(d.email, 80), mid: s(d.mid, 40), created: x.created || x.got || 0, st, auto, manual: man || '', hist: m.hist || [], result: res, shared: !!m.shared, appeal: m.appeal || null });
    };
    for (const a of urgent.allApps()) { const d = a.data || {}; one('urgent', a.id, String(a.id).replace('UA-', 'U-').slice(0, 8), a, d, d.position || a.title || 'Urgent job'); }
    for (const x of rj(F('inquiries.json'), [])) one('open', x.id, x.id, x, x, x.title || 'Application');
    return out.sort((a, b) => b.created - a.created);
  }

  // ---------- the room ----------
  function view(p, q = {}) {
    need(p); const L = all(), st = STS.includes(q.st) ? q.st : '', t = s(q.q, 60).toLowerCase(), ap = q.st === 'appeals';
    const counts = Object.fromEntries(STS.map(k => [k, L.filter(a => a.st === k).length]));
    const pick = L.filter(a => (ap ? a.appeal && a.appeal.st === 'sent' : !st || a.st === st) && (!t || [a.name, a.phone, a.title, a.ref].join(' ').toLowerCase().includes(t)));
    return { total: L.length, counts, appeals: L.filter(a => a.appeal && a.appeal.st === 'sent').length, labels: LABEL, next: NEXT, list: pick.slice(0, 300), more: Math.max(0, pick.length - 300) };
  }
  function record(id) { const S = rj(ST, {}); S[id] = S[id] || { hist: [] }; return S; }
  function setStatus(p, b) {
    need(p); const id = s(b.id, 40), a = all().find(x => x.id === id); if (!a) throw err('This application no longer exists.', 404);
    const to = String(b.st || ''); if (!STS.includes(to)) throw err('Choose a status.');
    if (to === 'withdrawn' && !b.forThem) throw err('Only the applicant withdraws (or tick that they asked you to).', 409);
    if (to !== 'withdrawn' && !(NEXT[a.st] || []).includes(to) && !realAdmin(p)) throw err(`From ${LABEL[a.st]} the next step is ${(NEXT[a.st] || []).map(x => LABEL[x]).join(' or ') || 'nothing — it is final'}.`, 409);
    const S = record(id), note = s(b.note, 300);
    S[id].st = to; S[id].t = Date.now(); S[id].hist = (S[id].hist || []).concat({ st: to, by: p.name, t: Date.now(), note }).slice(-50);
    if (to === 'reviewing' && S[id].appeal && S[id].appeal.st === 'sent') S[id].appeal = { ...S[id].appeal, st: 'accepted', by: p.name, at: Date.now(), answer: note || S[id].appeal.answer || '' };
    wj(ST, S); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `moved ${a.name}’s application (${a.title}) to ${LABEL[to]}${note ? ': ' + note : ''}` }); ping(); pushSoon();
    return { ok: true, st: to };
  }
  function setResult(p, b) {
    need(p); const id = s(b.id, 40), a = all().find(x => x.id === id); if (!a) throw err('This application no longer exists.', 404);
    const v = Number(b.s20); if (!(v >= 0 && v <= 20)) throw err('The mark is from 0 to 20.');
    const S = record(id); S[id].result = { s20: Math.round(v * 10) / 10, note: s(b.note, 400), by: p.name, t: Date.now() }; S[id].shared = !!b.share;
    S[id].hist = (S[id].hist || []).concat({ st: 'result', by: p.name, t: Date.now(), note: `${S[id].result.s20}/20${b.share ? ' (shared with the applicant)' : ''}` }).slice(-50);
    wj(ST, S); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `recorded ${a.name}’s interview result: ${S[id].result.s20}/20${b.share ? ', shared with them' : ''}` }); ping(); pushSoon();
    return { ok: true };
  }
  function share(p, b) {
    need(p); const id = s(b.id, 40), a = all().find(x => x.id === id); if (!a || !a.result) throw err('There is no interview result to share yet.', 409);
    const S = record(id); if (!S[id].result) S[id].result = { s20: a.result.s20, note: '', by: 'Interview panel', t: Date.now() };
    S[id].shared = b.on !== false; wj(ST, S); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `${S[id].shared ? 'shared' : 'hid'} ${a.name}’s interview result` }); ping(); pushSoon();
    return { ok: true };
  }
  function answerAppeal(p, b) {
    need(p); const id = s(b.id, 40), a = all().find(x => x.id === id); if (!a || !a.appeal || a.appeal.st !== 'sent') throw err('There is no open appeal on this application.', 409);
    const answer = s(b.answer, 400); if (answer.length < 5) throw err('Write a short answer for the applicant.');
    if (b.accept) return setStatus(p, { id, st: 'reviewing', note: answer });
    const S = record(id); S[id].appeal = { ...S[id].appeal, st: 'kept', by: p.name, at: Date.now(), answer };
    S[id].hist = (S[id].hist || []).concat({ st: 'appeal', by: p.name, t: Date.now(), note: 'Appeal answered: decision kept. ' + answer }).slice(-50);
    wj(ST, S); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `answered ${a.name}’s appeal (decision kept)` }); ping(); pushSoon();
    return { ok: true };
  }

  // ---------- with the website: what the applicant did (withdraw, appeal) and what they see ----------
  async function pull() {
    if (fs.existsSync(F('moved.json'))) return;
    let r; try { r = await (await urgent.remote('/api/hub/app-acts')).json(); } catch (e) { return; }
    const L = (r && r.acts) || []; if (!L.length) return;
    const A = all(), S = rj(ST, {}), done = [];
    for (const x of L) {
      done.push(x.id); const a = A.find(y => y.ref === x.ref && (!y.mid || y.mid === x.uid)); if (!a) continue;
      S[a.id] = S[a.id] || { hist: [] };
      if (x.act === 'withdraw' && !END.has(a.st)) { S[a.id].st = 'withdrawn'; S[a.id].t = Date.now(); S[a.id].hist = (S[a.id].hist || []).concat({ st: 'withdrawn', by: 'Applicant', t: x.t, note: s(x.text, 300) }).slice(-50); appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `${a.name} withdrew their application (${a.title})` }); }
      if (x.act === 'appeal' && a.st === 'rejected' && !S[a.id].appeal) { S[a.id].appeal = { st: 'sent', t: x.t, text: s(x.text, 600) }; appendActivity({ t: Date.now(), by: 'Website', uid: '', role: 'web', text: `${a.name} appealed the decision on ${a.title}` }); }
    }
    wj(ST, S); try { await urgent.remote('/api/hub/app-acts/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: done }) }); } catch (e) {}
    ping(); pushSoon();
  }
  let pushing = null, busy = false;
  const pushSoon = () => { clearTimeout(pushing); pushing = setTimeout(push, 800); };
  async function push() {
    if (busy || fs.existsSync(F('moved.json'))) return; busy = true;
    try {
      const sent = rj(SENT, {}), set = [];
      for (const a of all()) if (a.mid) {
        const v = { ref: a.ref, uid: a.mid, st: a.st, hist: a.hist.filter(h => STS.includes(h.st)).map(h => ({ st: h.st, t: h.t })).slice(-12),
          result: a.shared && a.result ? { s20: a.result.s20, note: a.result.note || '' } : null, appeal: a.appeal ? { st: a.appeal.st, answer: a.appeal.answer || '' } : null };
        const dig = JSON.stringify(v); if (sent[a.ref] !== dig) { set.push(v); sent[a.ref] = dig; }
      }
      for (let i = 0; i < set.length; i += 200) await urgent.remote('/api/hub/app-status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: set.slice(i, i + 200) }) });
      wj(SENT, sent);
    } catch (e) { /* the website isn't reachable: try again next minute */ } finally { busy = false; }
  }
  setInterval(() => { pull().then(push).catch(() => {}); }, 60000).unref(); setTimeout(() => pull().then(push).catch(() => {}), 15000).unref();

  return { view, setStatus, setResult, share, answerAppeal, pull, push, may, _t: { all, autoOf } };
};
