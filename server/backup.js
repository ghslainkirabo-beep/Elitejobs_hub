// Nightly backup of every Hub data file: a dated folder under DATA_DIR/backups,
// the newest `keep` snapshots retained. Same-disk copies — they protect against
// a bad write or a lost record, and the IT room can always restore from them.
const fs = require('fs');
const path = require('path');

const EXT = /\.(json|jsonl|txt)$/; // data files only — never directories, media or logs

module.exports = function makeBackup({ DATA_DIR, keep = 30, now = Date.now } = {}) {
  const BDIR = path.join(DATA_DIR, 'backups');
  const dataFiles = () => {
    try {
      return fs.readdirSync(DATA_DIR, { withFileTypes: true })
        .filter(e => e.isFile() && EXT.test(e.name) && !e.name.endsWith('.tmp'))
        .map(e => e.name);
    } catch (e) { return []; }
  };
  const dirs = () => {
    try {
      return fs.readdirSync(BDIR, { withFileTypes: true })
        .filter(e => e.isDirectory()).map(e => e.name).sort();
    } catch (e) { return []; }
  };
  function run() {
    fs.mkdirSync(BDIR, { recursive: true });
    const at = new Date(now()).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const dest = path.join(BDIR, at);
    fs.mkdirSync(dest);
    let copied = 0, failed = 0;
    for (const f of dataFiles()) {
      try { fs.copyFileSync(path.join(DATA_DIR, f), path.join(dest, f)); copied++; }
      catch (e) { failed++; }
    }
    if (!copied) { try { fs.rmSync(dest, { recursive: true, force: true }); } catch (e) {} return { at, files: 0, failed }; }
    const all = dirs();
    while (all.length > keep) { const old = all.shift(); try { fs.rmSync(path.join(BDIR, old), { recursive: true, force: true }); } catch (e) {} }
    return { at, files: copied, failed, total: Math.min(all.length + 1, keep) };
  }
  return { run, dirs, dir: BDIR };
};
