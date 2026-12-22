// Data schema versioning: old files are stamped forward once, numbered upgrades apply in order.
const assert = require('assert');
const { SCHEMA, upgrade } = require('../server/schema.js');
assert.equal(SCHEMA, 1, 'current schema is 1');
const old = upgrade({ n: 200, staff: [] });
assert.equal(old.schema, 1, 'a file with no schema is stamped forward');
assert.deepEqual(upgrade({ schema: 1, x: 1 }), { schema: 1, x: 1 }, 'current files pass through untouched');
assert.equal(upgrade(null), null, 'null safe');
assert.equal(upgrade([1, 2]).length, 2, 'arrays untouched');
assert.equal(upgrade('x'), 'x', 'non-objects untouched');
console.log('ALL PASS'); process.exit(0);
