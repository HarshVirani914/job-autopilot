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

export { fakePdf } from '../../../fake-pdf.ts';
