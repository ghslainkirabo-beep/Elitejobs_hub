// Category photos (boss, Dec 2026): the website's job photos come only from photos the office uploads for each
// category, never from photos fetched online. Uploading or removing a photo updates the website within seconds.
// The first time this runs, the online (Pixabay) photos are taken off the website, so only uploads remain.
const fs = require('fs'), path = require('path');
module.exports = function ({ DATA_DIR, urgent, appendActivity, broadcast, groups, fallback, setCombine }) {
  const F = path.join(DATA_DIR, 'catphotos.json'), ON = path.join(DATA_DIR, 'photos-uploads-only.flag');
  const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const wj = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
  const err = (m, code = 400) => Object.assign(new Error(m), { code });
  const realAdmin = p => !!(p && p.role === 'admin' && !String(p.name).includes('@'));
  const may = p => !!p && (realAdmin(p) || ['it', 'mktm', 'mkt', 'hr'].includes(p.role));
  const need = p => { if (!may(p)) throw err('Category photos are for Admin, IT, Marketing and HR.', 403); };
  const KEY = /^(tpl|job|field):[a-z-]{2,40}$/;
  const keys = () => Object.keys(groups());
  const label = k => { const [t, n] = k.split(':'); const w = n.replace(/-/g, ' '); return { t, name: w.charAt(0).toUpperCase() + w.slice(1) }; };
  // what the website shows: the office's uploads for a category; where there are none, the checked photo of that exact job
  const merge = fb => { const d = rj(F, {}), out = {}; for (const [k, L] of Object.entries(fb || {})) if (L && L.length) out[k] = L.slice(0, 8); for (const [k, L] of Object.entries(d)) if (L.length) out[k] = L.map(x => x.u).slice(0, 8); return out; };
  const map = () => merge(fallback ? fallback() : {});
  if (setCombine) setCombine(merge);
  const push = () => urgent.remote('/api/hub/fieldpics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ map: map() }) });
  const uploadsOnly = () => false;
  async function start() {                      // the photos are back (Dec 2026): uploads first, then the photo of the exact job
    if (fs.existsSync(path.join(DATA_DIR, 'moved.json')) || fs.existsSync(path.join(DATA_DIR, 'photos-back.flag'))) return;
    try { await push(); fs.writeFileSync(path.join(DATA_DIR, 'photos-back.flag'), String(Date.now())); try { fs.unlinkSync(ON); } catch (e) {} appendActivity({ t: Date.now(), by: 'the Hub (automatic)', uid: '', role: 'it', text: 'put the job photos back on the website: uploads first, otherwise a photo of that exact job' }); broadcast({ type: 'catphotos' }); } catch (e) { /* website not reachable: try again later */ }
  }
  setTimeout(start, 20000).unref(); setInterval(start, 10 * 60e3).unref();
  function view(p) {
    need(p); const d = rj(F, {});
    const fb = fallback ? fallback() : {};
    return { uploadsOnly: false, groups: keys().map(k => ({ k, ...label(k), photos: d[k] || [], auto: (d[k] || []).length ? [] : (fb[k] || []).slice(0, 3) })) };
  }
  async function upload(p, b) {
    need(p); const k = String(b.key || ''); if (!KEY.test(k) || !keys().includes(k)) throw err('Choose a category.');
    const d = rj(F, {}); if ((d[k] || []).length >= 8) throw err('This category already has 8 photos. Remove one first.', 409);
    const r = await urgent.remote('/api/hub/media', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mime: String(b.mime || ''), b64: String(b.b64 || ''), src: 'upload', by: p.name, tags: k }) });
    const j = await r.json().catch(() => ({})); if (!r.ok || !j.url) throw err(j.error || 'The website didn’t take the photo. Try again.', 502);
    const d2 = rj(F, {}); d2[k] = (d2[k] || []).concat({ u: j.url, by: p.name, t: Date.now() }); wj(F, d2);
    await push().catch(() => {}); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `uploaded a photo for ${label(k).name} (${label(k).t})` }); broadcast({ type: 'catphotos' });
    return { ok: true, url: j.url };
  }
  async function remove(p, b) {
    need(p); const k = String(b.key || ''), d = rj(F, {}); if (!d[k]) throw err('Not found', 404);
    const n = d[k].length; d[k] = d[k].filter(x => x.u !== b.u); if (d[k].length === n) throw err('Not found', 404); wj(F, d);
    await push().catch(() => {}); appendActivity({ t: Date.now(), by: p.name, uid: p.id, role: p.role, text: `removed a photo from ${label(k).name}` }); broadcast({ type: 'catphotos' });
    return { ok: true };
  }
  return { view, upload, remove, uploadsOnly, may };
};
