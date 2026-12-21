// Shared input validation: cleaned text, bounded length, ids, enums, days — one rulebook for every route.
const assert = require('assert');
const V = require('../server/validate.js');
assert.equal(V.str('  hi\u0007  '), 'hi', 'trimmed, control characters stripped');
assert.throws(() => V.str('', { min: 2, label: 'A name' }), /A name is needed/);
assert.throws(() => V.str('x'.repeat(501)), /500 characters or fewer/);
assert.equal(V.oneOf('daily', ['daily', 'weekly'], 'period'), 'daily');
assert.throws(() => V.oneOf('yearly', ['daily'], 'period'), /Unknown period/);
assert.equal(V.id('ELR-0001'), 'ELR-0001');
assert.throws(() => V.id('../etc/passwd'), /Bad id/);
assert.throws(() => V.id('a'.repeat(65)), /Bad id/);
assert.throws(() => V.int('abc'), /Bad value/);
assert.equal(V.int('42', { min: 1, max: 100 }), 42);
assert.throws(() => V.int(101, { max: 100 }), /Bad value/);
assert.equal(V.day('2026-12-17'), '2026-12-17');
assert.equal(V.day(''), '', 'empty day stays empty');
assert.throws(() => V.day('17/12/2026'), /Bad day/);
console.log('ALL PASS'); process.exit(0);
