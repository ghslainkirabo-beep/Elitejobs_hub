// PDF text extraction (used by CVs and tasking notes): the unpdf 3.x API still
// returns text exactly the way server/cvs.js and server/tasking.js call it.
// Runs in server/ so the import resolves the same way production code does.
const assert = require('assert'), path = require('path'), { execFileSync } = require('child_process');

// A minimal one-page PDF containing the phrase below.
const phrase = 'Elitejobs PDF check 2026';
const body =
  'BT /F1 12 Tf 20 50 Td (' + phrase + ') Tj ET';
const objs = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
];
let pdf = '%PDF-1.4\n';
const offsets = [];
objs.forEach((o, i) => { offsets.push(pdf.length); pdf += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
const xref = pdf.length;
pdf += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
for (const off of offsets) pdf += String(off).padStart(10, '0') + ' 00000 n \n';
pdf += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';

const script = `
const { getDocumentProxy, extractText } = await import('unpdf');
const bytes = Uint8Array.from(Buffer.from(${JSON.stringify(Buffer.from(pdf).toString('base64'))}, 'base64'));
const { text } = await extractText(await getDocumentProxy(bytes), { mergePages: true });
const s = Array.isArray(text) ? text.join('\\n') : String(text || '');
if (!s.includes(${JSON.stringify(phrase)})) { console.error('EXTRACTED: ' + s); process.exit(1); }
console.log('EXTRACT_OK');
`;
const out = execFileSync(process.execPath, ['--input-type=module', '-e', script],
  { cwd: path.join(__dirname, '..', 'server'), encoding: 'utf8' });
assert.ok(out.includes('EXTRACT_OK'), 'extraction ran: ' + out);
console.log('ALL PASS');
process.exit(0);
