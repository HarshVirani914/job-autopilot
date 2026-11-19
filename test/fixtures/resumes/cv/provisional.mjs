// Fake promote command: the real cv/provisional.mjs command line (approve <id> [--en ..]
// [--de ..], reject <id>). approve moves the item out of library/provisional.yml into
// library/promoted.yml with approved: true and the edits; reject drops it.
// FAKE_CV_FAIL=provisional makes it fail.
import fs from 'node:fs';
import { parse, stringify } from 'yaml';
import { die } from './fake.mjs';

if ((process.env.FAKE_CV_FAIL ?? '').split(',').includes('provisional')) die('fake provisional failure');
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  else pos.push(rest[i]);
}
const FILE = 'library/provisional.yml';
const doc = parse(fs.readFileSync(FILE, 'utf8')) ?? {};
const items = doc.items ?? [];
const id = pos[0];
const item = items.find((i) => i.id === id);
if (!item) die(`no provisional item "${id}"`);
const remaining = items.filter((i) => i.id !== id);
fs.writeFileSync(FILE, stringify({ ...doc, items: remaining }));

switch (cmd) {
  case 'approve': {
    const PROMOTED = 'library/promoted.yml';
    const promoted = fs.existsSync(PROMOTED) ? parse(fs.readFileSync(PROMOTED, 'utf8')) ?? [] : [];
    const { for_app: _forApp, critical: _critical, proposed: _proposed, ...kept } = item;
    promoted.push({ ...kept, ...(typeof flags.en === 'string' ? { en: flags.en } : {}), ...(typeof flags.de === 'string' ? { de: flags.de } : {}), approved: true });
    fs.writeFileSync(PROMOTED, stringify(promoted));
    console.log(`✓ ${id} approved → library/promoted.yml`);
    break;
  }
  case 'reject':
    console.log(`✓ ${id} rejected`);
    break;
  default:
    die(`fake provisional: ${cmd} is not supported`);
}
