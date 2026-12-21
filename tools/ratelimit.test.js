// Per-identity rate limit: floods get 429 with a retry hint, other identities and the next window are free.
const assert = require('assert');
const mk = require('../server/ratelimit.js');
let now = 1000;
const L = mk({ windowMs: 1000, max: 3, now: () => now });
assert.ok(L.check('a').ok); assert.ok(L.check('a').ok); assert.ok(L.check('a').ok, 'first three pass');
const r = L.check('a');
assert.equal(r.ok, false, 'the fourth inside the window is blocked');
assert.ok(r.retryAfter >= 1, 'says when to come back');
assert.ok(L.check('b').ok, 'another identity is unaffected');
now += 1001;
assert.ok(L.check('a').ok, 'the window slides — allowed again after it passes');
console.log('ALL PASS'); process.exit(0);
