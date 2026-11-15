// Fake check-truth: passes when cv.content.yml exists; --json reports the provisional
// items the CV uses, as the real script does.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { provisional as provisionalItems, start } from './fake.mjs';

const { appDir, app, fail } = start('check-truth');
const json = process.argv.includes('--json');
const content = path.join(appDir, 'cv.content.yml');
const errors = [];
if (!fs.existsSync(content)) errors.push('cv.content.yml not found');
if (fail) errors.push('cv.content.yml: number "99" not found in stories/ or the profile');
const used = fs.existsSync(content) ? parse(fs.readFileSync(content, 'utf8')).bullets : [];
const provisional = provisionalItems()
  .filter((i) => i.for_app === app && used.includes(i.id))
  .map((i) => ({ id: i.id, critical: Boolean(i.critical) }));
if (json) {
  console.log(JSON.stringify({ ok: errors.length === 0, errors, notes: [], provisional }, null, 2));
} else {
  for (const e of errors) console.error(`✗ ${e}`);
  if (!errors.length) console.log('✓ truth check passed');
}
process.exit(errors.length ? 1 : 0);
