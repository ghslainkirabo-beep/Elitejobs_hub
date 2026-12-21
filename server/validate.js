// One shared place for request-input rules, so every route checks the same way.
// Each helper returns the cleaned value or throws a 400 the client can show.
const bad = msg => Object.assign(new Error(msg), { code: 'BAD_INPUT', status: 400 });
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// Free text: trimmed, control characters removed, length bounded.
function str(v, { min = 0, max = 500, label = 'value' } = {}) {
  const s = String(v == null ? '' : v).replace(CTRL, '').trim();
  if (s.length < min) throw bad(label + ' is needed.');
  if (s.length > max) throw bad(label + ' must be ' + max + ' characters or fewer.');
  return s;
}
// Exactly one of the allowed words.
function oneOf(v, list, label = 'value') {
  const s = String(v == null ? '' : v);
  if (!list.includes(s)) throw bad('Unknown ' + label + '.');
  return s;
}
// Ids the Hub itself issues (letters, digits, dash, underscore).
function id(v, label = 'id') {
  const s = String(v == null ? '' : v);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw bad('Bad ' + label + '.');
  return s;
}
// Whole number inside a range.
function int(v, { min = 0, max = 1e9, label = 'value' } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad('Bad ' + label + '.');
  return n;
}
// Calendar day as YYYY-MM-DD (empty allowed — routes treat it as "today").
function day(v) {
  const s = String(v == null ? '' : v);
  if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('Bad day.');
  return s;
}

module.exports = { str, oneOf, id, int, day, bad };
