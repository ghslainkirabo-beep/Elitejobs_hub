// Run on the Hub host. Read-only, offline. Never print settings, titles or staff records.
const fs = require('node:fs');
const path = require('node:path');

function inspect(dir, exports = [], now = Date.now()) {
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = read(path.join(dir, 'vflow.json'));
  if (!Array.isArray(data.vacs)) throw Error('Expected a Hub vflow.json with a vacs array');
  const smsFile = path.join(dir, 'sms-config.json');
  const sms = fs.existsSync(smsFile) ? read(smsFile) : {};
  const provider = ({ pindo: 'Pindo', at: 'Africa’s Talking' })[sms.provider] || 'Unknown or unset';
  const known = new Set();
  for (const file of exports) {
    const { posts } = read(file);
    if (!Array.isArray(posts) || posts.some(p => !p?.id)) throw Error('Expected a posts export with IDs');
    for (const p of posts) known.add(p.id);
  }
  const result = { provider, smsSettingsPresent: !!(sms.key &&
    (sms.provider === 'pindo' || (sms.provider === 'at' && sms.username))),
    vacancies: data.vacs.length, withoutPostId: 0, distinctPosts: 0,
    duplicateReferences: 0, expired: 0, matched: exports.length ? 0 : null,
    absentFromExports: exports.length ? [] : null };
  const seen = new Set();
  for (const v of data.vacs) {
    const id = v.post?.id;
    if (!id) { result.withoutPostId++; continue; }
    if (seen.has(id)) { result.duplicateReferences++; continue; }
    seen.add(id);
    if (v.post.ends > 0 && v.post.ends <= now) result.expired++;
    if (!exports.length) continue;
    if (known.has(id)) result.matched++;
    else result.absentFromExports.push(id);
  }
  result.distinctPosts = seen.size;
  return result;
}

if (require.main === module) {
  const [, , dir = process.env.HUB_DATA_DIR, ...files] = process.argv;
  if (!dir) throw Error('Supply the Hub data folder followed by optional active and archive JSON exports');
  try {
    console.log(JSON.stringify(inspect(dir, files), null, 2));
    console.error('Absence may indicate export limits, removal or expiry. Verify before any recovery.');
  } catch (e) {
    console.error('Cannot inspect records. Check folder, permissions and JSON format.', e.code || '');
    process.exitCode = 1;
  }
}
module.exports = inspect;
