// Shared by the fake cv scripts: the application folder, its front matter, failures.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

export function start(command) {
  const appDir = path.resolve(process.argv[2] ?? '');
  const fail = (process.env.FAKE_CV_FAIL ?? '').split(',').includes(command);
  return { appDir, app: path.basename(appDir), fail };
}

export function frontMatter(appDir) {
  const file = path.join(appDir, 'job_posting.md');
  if (!fs.existsSync(file)) die(`${file} not found — Step 2 writes it`);
  const m = fs.readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---/);
  if (!m) die(`${file}: missing YAML front matter`);
  // Read as the real scripts' js-yaml does (YAML 1.1): a bare date becomes a Date.
  const jd = parse(m[1], { version: '1.1' });
  for (const k of ['send_date', 'start_date']) if (jd[k] != null && typeof jd[k] !== 'string') die(`not an ISO date: ${jd[k]}`);
  return jd;
}

/** library/provisional.yml's items, read as js-yaml does; `proposed` must stay a string. */
export function provisional() {
  const items = parse(fs.readFileSync('library/provisional.yml', 'utf8'), { version: '1.1' })?.items ?? [];
  for (const i of items) if (i.proposed != null && typeof i.proposed !== 'string') die(`provisional.yml: "${i.id}" proposed is not a string`);
  return items;
}

export function die(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

/**
 * A small valid PDF with one A4 page per marker; each page's content stream shows its
 * marker, so a test can tell the pages of a merged PDF apart. Objects: 1 catalog,
 * 2 page tree, 3 font, then a page and its content stream per marker.
 */
export function fakePdf(...markers) {
  const pages = markers.map((_, i) => 4 + 2 * i);
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((p) => `${p} 0 R`).join(' ')}] /Count ${markers.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  markers.forEach((marker, i) => {
    const content = `BT /F1 12 Tf 72 720 Td (${marker}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${pages[i] + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = '%PDF-1.7\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
