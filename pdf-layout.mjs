import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { getDocument } = await import(pathToFileURL(process.env.PDFJS_MODULE).href);

function horizontalLines(items) {
  const lines = [];
  for (const item of items.sort((a, b) => a.y - b.y)) {
    const line = lines.at(-1);
    if (line && Math.abs(item.y - line.y) < 2) line.cells.push(item);
    else lines.push({ y: item.y, cells: [item] });
  }
  for (const line of lines) {
    line.cells.sort((a, b) => a.x - b.x);
    line.text = line.cells.map(cell => cell.text).join(' ');
  }
  return lines;
}

function recoverTable(lines, page) {
  const text = lines.map(line => line.text).join('\n');
  const specs = [];
  if (/Altivar\s*320\s+Short Circuit Current Ratings/i.test(text) && /Power\s+Ratings/i.test(text)) {
    const unit = lines.flatMap(line => line.cells).find(cell => /^kW$/.test(cell.text));
    if (unit) {
      for (const line of lines.filter(line => line.y > unit.y)) {
        const model = line.cells.filter(cell => /^ATV320[A-Z0-9]{6}$/.test(cell.text));
        const value = line.cells.filter(cell => /^\d+(?:\.\d+)?$/.test(cell.text) && Math.abs(cell.center - unit.center) < 9);
        if (model.length === 1 && value.length === 1 && model[0].x > unit.x + 25) {
          specs.push({ model: model[0].text, parameter: 'power rating', value: value[0].text, unit: 'kW', condition: '', page });
        }
      }
    }
  }
  if (/Ratings and Specifications/i.test(text)) {
    const label = lines.find(line => /\bSensing\s+distance\b/i.test(line.text) && line.cells[0].x < 100);
    if (label) {
      const headers = lines.filter(line => label.y - line.y > 0 && label.y - line.y < 95 && /Pre-wired/i.test(line.text) &&
        (line.text.match(/\bE3Z-[A-Z]\d{2}\b/g) ?? []).length >= 3);
      for (const header of headers) {
        const models = header.cells.filter(cell => /^E3Z-[A-Z]\d{2}$/.test(cell.text));
        for (const [index, model] of models.entries()) {
        if (!/^E3Z-D\d{2}$/.test(model.text) || !models[index - 1] || !models[index + 1]) continue;
        const left = (models[index - 1].center + model.center) / 2;
        const right = (model.center + models[index + 1].center) / 2;
        const valueLines = lines.filter(line => Math.abs(line.y - label.y) < 15).map(line =>
          line.cells.filter(cell => cell.center >= left && cell.center < right).map(cell => cell.text).join(' '));
        const cell = valueLines.join(' ').replace(/\s+/g, ' ').trim();
        const value = cell.match(/^(\d+(?:\.\d+)?)\s*(mm|m)\s*\(white paper:\s*(\d+\s*[×x]\s*\d+\s*mm)\s*\)$/i);
        if (value) specs.push({ model: model.text, parameter: 'sensing distance', value: value[1],
          unit: value[2], condition: 'white paper target: ' + value[3], page });
        }
      }
    }
  }
  return { text, specs };
}

async function analyze(pdf) {
  if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Choose a valid PDF.');
  const loading = getDocument({ data: Uint8Array.from(pdf), isEvalSupported: false, useSystemFonts: false });
  try {
    const doc = await loading.promise;
    if (doc.numPages > 100) throw new Error('PDF page limit exceeded.');
    const pages = [];
    const rows = new Map();
    const conflicts = new Set();
    let totalText = 0;
    for (let page = 1; page <= doc.numPages; page++) {
      const { items } = await (await doc.getPage(page)).getTextContent();
      const cells = items.filter(item => item.str?.trim() && item.transform[0] > 0 &&
        Math.abs(item.transform[1]) < 0.01).map(item => ({
        text: item.str.trim(), x: item.transform[4], center: item.transform[4] + item.width / 2, y: -item.transform[5],
      }));
      const result = recoverTable(horizontalLines(cells), page);
      totalText += result.text.length;
      if (totalText > 500000) throw new Error('PDF text limit exceeded.');
      pages.push(result.text);
      for (const row of result.specs) {
        const key = JSON.stringify([row.model, row.parameter]);
        const previous = rows.get(key);
        if (previous && (previous.value !== row.value || previous.unit !== row.unit || previous.condition !== row.condition)) conflicts.add(key);
        else if (!previous) rows.set(key, row);
      }
    }
    const specs = [...rows].filter(([key]) => !conflicts.has(key)).map(([, row]) => row);
    const { info } = await doc.getMetadata().catch(() => ({}));
    const title = typeof info?.Title === 'string' ? info.Title.trim() : '';
    const cover = pages[0] ?? '';
    let identity;
    const omron = [cover, title].join('\n').match(/\bCSM_E3Z_DS_E_(\d+)_(\d+)\b/i);
    const annex = cover.match(/\bNVE21777[ ._-]?(\d{2})\b/i);
    const quickStart = cover.match(/\bNVE21763[ ._-]?(\d{2})\b/i);
    if (omron && /Compact Photoelectric Sensor/i.test(cover)) {
      identity = { docId: 'omron-e3z-ds', source: 'OMRON E3Z Photoelectric Sensor Data Sheet',
        family: 'E3Z', version: omron[1] + '.' + omron[2] };
    } else if (annex && /ATV320/i.test(cover) && /Short.Circuit Current Ratings/i.test(cover)) {
      identity = { docId: 'schneider-atv320-nve21777', source: 'Schneider Electric ATV320 Getting Started Annex (NVE21777)',
        family: 'ATV320', version: annex[1] };
    } else if (quickStart && /Getting Started With ATV320/i.test(cover)) {
      identity = { docId: 'schneider-atv320-nve21763', source: 'Schneider Electric Getting Started with ATV320 (NVE21763)',
        family: 'ATV320', version: quickStart[1] };
    }
    return { pdfSha256: createHash('sha256').update(pdf).digest('hex'), numpages: doc.numPages, text: pages, specs, title, identity };
  } finally {
    await loading.destroy();
  }
}

if (process.argv[2]) {
  const { numpages, specs, title, identity } = await analyze(await readFile(process.argv[2]));
  console.log(JSON.stringify({ numpages, title, identity, specs }));
} else {
  const maxBytes = 10 * 1024 * 1024;
  let busy = false;
  createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/extract') { response.writeHead(404).end(); return; }
    const length = Number(request.headers['content-length']);
    if (length > maxBytes) { response.writeHead(413).end(); return; }
    if (busy) { response.writeHead(429).end(); return; }
    busy = true;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes <= maxBytes) chunks.push(chunk);
      }
      if (!bytes || bytes > maxBytes) { response.writeHead(413).end(); return; }
      const result = await analyze(Buffer.concat(chunks));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      console.error('PDF extraction failed:', error.name, error.message);
      response.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Could not process this PDF.' }));
    } finally {
      busy = false;
    }
  }).listen(7820, '0.0.0.0');
}
