import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [manifestPath, pdfPath] = process.argv.slice(2);
if (!manifestPath || !pdfPath) throw new Error('Usage: node import-reviewed-specs.mjs reviewed.json manual.pdf');
const manual = JSON.parse(readFileSync(manifestPath, 'utf8'));
const pdf = readFileSync(pdfPath);
const hash = createHash('sha256').update(pdf).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim() && value.length <= 250;
if (pdf.subarray(0, 5).toString() !== '%PDF-' || manual.pdfSha256 !== hash) {
  throw new Error('The PDF does not match the reviewed revision.');
}
if (![manual.docId, manual.source, manual.version, manual.family].every(nonempty) ||
    !Number.isSafeInteger(manual.pageCount) || manual.pageCount < 1 ||
    !Array.isArray(manual.specs) || !manual.specs.length || manual.specs.length > 500) {
  throw new Error('Invalid reviewed manual metadata.');
}
const keys = new Set();
for (const row of manual.specs) {
  if (![row.model, row.parameter, row.value, row.unit].every(nonempty) ||
      typeof row.condition !== 'string' || row.condition.length > 250 ||
      !Number.isSafeInteger(row.page) || row.page < 1 || row.page > manual.pageCount) {
    throw new Error('Invalid specification row.');
  }
  const key = JSON.stringify([row.model.toUpperCase(), row.parameter.toLowerCase(), row.condition.toLowerCase()]);
  if (keys.has(key)) throw new Error('Duplicate model, parameter and test condition.');
  keys.add(key);
}

const endpoint = (process.env.RAG_QDRANT_URL ?? 'http://qdrant:6333') + '/collections/industrial_rag_verified_specs';
async function request(url, method, body) {
  const response = await fetch(url, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(method + ' ' + url + ' failed: ' + response.status + ' ' + await response.text());
  return response.json();
}
const existing = await fetch(endpoint, { signal: AbortSignal.timeout(15000) });
if (existing.status === 404) await request(endpoint, 'PUT', { vectors: {}, on_disk_payload: true });
else if (!existing.ok) throw new Error('Qdrant collection check failed: ' + existing.status);
const identity = createHash('sha256').update(JSON.stringify([manual.docId, manual.version])).digest('hex');
const pointId = identity.slice(0, 32).replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
const pointUrl = endpoint + '/points/' + pointId;
const existingRevision = await fetch(pointUrl, { signal: AbortSignal.timeout(15000) });
if (existingRevision.ok) {
  const { result } = await existingRevision.json();
  if (result?.payload.pdfSha256 !== hash) throw new Error('The PDF changed. Review and import it under a new revision.');
} else if (existingRevision.status !== 404) {
  throw new Error('Revision check failed: ' + existingRevision.status);
}
await request(endpoint + '/points?wait=true', 'PUT', { points: [{ id: pointId, vector: {}, payload: manual }] });
const { result } = await request(pointUrl, 'GET');
if (result?.payload.pdfSha256 !== hash || result.payload.specs.length !== manual.specs.length) throw new Error('Read-back verification failed.');
console.log('Verified ' + manual.docId + ' revision ' + manual.version + ': ' + manual.specs.length + ' rows.');
