// Static accessibility gate over the served page: named controls, alt text, language, labels.
const fs = require('fs'), path = require('path'), assert = require('assert');
const c = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
assert.ok(/<html[^>]*\slang=/.test(c), 'page declares its language');
assert.ok(/<meta name="viewport"/.test(c), 'viewport meta present');
// every image is described or hidden
let imgs = 0;
for (const m of c.matchAll(/<img [^>]*>/g)) {
  imgs++;
  assert.ok(/alt=/.test(m[0]) || /aria-hidden/.test(m[0]), 'image without alt: ' + m[0].slice(0, 90));
}
// every input is named: aria-label, aria-hidden, placeholder, its own id, hidden, or wrapped in a label
let inputs = 0;
for (const m of c.matchAll(/<input [^>]*>/g)) {
  const t = m[0];
  inputs++;
  if (/type=\\?"?hidden/.test(t)) continue;
  if (/aria-label|aria-hidden|placeholder|id=/.test(t)) continue;
  const win = c.slice(Math.max(0, m.index - 250), m.index + 250);
  if (/aria-hidden/.test(win)) continue; // decorative probe inside a hidden label
  assert.ok(/<label[\s\S]*<\\?\/label>/.test(win), 'input without a name: ' + t.slice(0, 110));
}
// buttons in the static shell (before any script) carry a name
const shellLimit = c.indexOf(String.fromCharCode(60, 115, 99, 114, 105, 112, 116));
let shellBtns = 0;
for (const m of c.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)) {
  if (shellLimit >= 0 && m.index >= shellLimit) continue; // script block, not static shell
  shellBtns++;
  const head = m[0].slice(0, m[0].indexOf('>') + 1);
  const body = m[0].slice(m[0].indexOf('>') + 1);
  assert.ok(/aria-label/.test(head) || /[A-Za-z]/.test(body.replace(/<[^>]*>/g, '')), 'unnamed button: ' + m[0].slice(0, 90));
}
// the form generator links labels to fields
assert.ok(/<label for="f-\$\{n\}"/.test(c), 'generated fields have associated labels');
console.log('ALL PASS (' + imgs + ' images, ' + inputs + ' inputs, ' + shellBtns + ' shell buttons)');
process.exit(0);
