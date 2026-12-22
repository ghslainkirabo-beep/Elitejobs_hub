// Data-schema versioning: the state file carries `schema`, and every upgrade is a
// numbered, idempotent step. Old files (no schema field) start at 0 and are
// brought forward on first load — nothing else ever rewrites stored data.
const SCHEMA = 1;

// Add future steps as { to: 2, run(s) { ... } } in order; `upgrade` applies any
// step above the file's version up to SCHEMA.
const UPGRADES = [
  // Step 0 → 1: stamp the version. Legacy field defaults (empSeq, grants, …)
  // are already applied by the readers themselves.
  { to: 1, run(s) { /* stamp only */ } }
];

function upgrade(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return s;
  const from = Number(s.schema || 0);
  if (from === SCHEMA) return s;
  for (const u of UPGRADES) if (u.to > from && u.to <= SCHEMA) { try { u.run(s); } catch (e) {} }
  s.schema = SCHEMA;
  return s;
}

module.exports = { SCHEMA, UPGRADES, upgrade };
