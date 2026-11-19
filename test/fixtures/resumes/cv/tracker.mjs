// Fake tracker script: the real command line for add, set and note, writing
// applications/tracker.yml and tracker.md with the real statuses and channels. FAKE_CV_FAIL=tracker
// makes it fail.
import fs from 'node:fs';
import { parse, stringify } from 'yaml';
import { die } from './fake.mjs';

const STATUSES = ['Evaluated', 'Skipped', 'Drafting', 'Queued', 'NeedsYou', 'Submitted', 'Applied', 'Interviewing', 'Offer', 'Rejected', 'Withdrawn'];
const CHANNELS = ['manual', 'autopilot'];
const FILE = 'applications/tracker.yml';

if ((process.env.FAKE_CV_FAIL ?? '').split(',').includes('tracker')) die('fake tracker failure');
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const k = rest[i].slice(2);
    const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
    flags[k] = v;
  } else pos.push(rest[i]);
}
const entries = fs.existsSync(FILE) ? parse(fs.readFileSync(FILE, 'utf8')) ?? [] : [];
const key = (e) => `${e.company}|${e.role}`.toLowerCase();

switch (cmd) {
  case 'add': {
    if (!flags.company || !flags.role) die('add needs --company and --role');
    const status = flags.status ?? 'Drafting';
    if (!STATUSES.includes(status)) die(`invalid status "${status}"`);
    if (flags.channel !== undefined && !CHANNELS.includes(flags.channel)) die(`invalid channel "${flags.channel}"`);
    const entry = { company: flags.company, role: flags.role, folder: flags.folder ?? '', source_url: flags.url ?? '', status, verdict: flags.verdict ?? '', channel: flags.channel ?? 'manual', notes: '' };
    const i = entries.findIndex((e) => key(e) === key(entry));
    if (i === -1) entries.push(entry);
    else entries[i] = { ...entries[i], ...Object.fromEntries(Object.entries(entry).filter(([k]) => k !== 'notes')) };
    break;
  }
  case 'set': {
    const [query, status] = pos;
    if (!STATUSES.includes(status)) die(`invalid status "${status}"`);
    const hits = entries.filter((e) => e.folder.toLowerCase() === String(query).toLowerCase());
    if (hits.length !== 1) die(`no application matches "${query}"`);
    hits[0].status = status;
    break;
  }
  case 'note': {
    const [query, text] = pos;
    const hits = entries.filter((e) => e.folder.toLowerCase() === String(query).toLowerCase());
    if (hits.length !== 1) die(`no application matches "${query}"`);
    hits[0].notes = text;
    break;
  }
  default:
    die(`fake tracker: ${cmd} is not supported`);
}
fs.mkdirSync('applications', { recursive: true });
fs.writeFileSync(FILE, stringify(entries));
// As the real script does, rewrite the markdown view next to the yml.
fs.writeFileSync('applications/tracker.md', `# Tracker\n\n${entries.map((e) => `- ${e.company} / ${e.role}: ${e.status}`).join('\n')}\n`);
console.log(`✓ ${cmd}`);
