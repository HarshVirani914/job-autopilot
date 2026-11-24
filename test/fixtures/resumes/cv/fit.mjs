// Fake fit: a must-have naming Python is "have", one naming a team "needs judgement",
// one ending in "(plus)" "partially", the rest "missing". Keeps the agent sections once
// a verdict is filled in, as the real script does.
import fs from 'node:fs';
import path from 'node:path';
import { die, frontMatter, start } from './fake.mjs';

const { appDir, fail } = start('fit');
const jd = frontMatter(appDir);
if (fail) die('fake fit failure');
const status = (m) => (/python/i.test(m) ? 'have' : /team/i.test(m) ? 'needs judgement' : /\(plus\)$/.test(m) ? 'partially' : 'missing');
const rows = jd.must_haves.map((m) => ({ m, s: status(m) }));
const verdict = rows.some((r) => r.s === 'missing') ? 'fix first' : 'apply';
let text = `# Fit — ${jd.company}: ${jd.role}

## Hard filters

| Check | Status | Detail |
|---|---|---|
| Location | compatible | ${jd.city} |

## Must-haves

| Must-have | Status | Have | Missing | Evidence |
|---|---|---|---|---|
${rows.map((r) => `| ${r.m} | ${r.s} | — | — | ${r.s === 'have' ? 'stories/techstaunch.yml' : '—'} |`).join('\n')}

## Proposed verdict (script)

**${verdict}**: fake

## Needs judgement (agent)

${rows.filter((r) => r.s === 'needs judgement' || r.s === 'partially').map((r) => `- ${r.m}: `).join('\n') || '- none'}

## Final verdict (agent, then the user)

- Verdict:
- Reason (one line):
- What to fix first (if "fix first"):
`;
const file = path.join(appDir, 'fit.md');
const cut = '## Needs judgement (agent)';
if (fs.existsSync(file)) {
  const old = fs.readFileSync(file, 'utf8');
  if (/- Verdict:\s*\S/.test(old) && old.includes(cut)) text = text.slice(0, text.indexOf(cut)) + old.slice(old.indexOf(cut));
}
fs.writeFileSync(file, text);
for (const r of rows) console.log(`${r.s.padEnd(20)} must-have: ${r.m}`);
console.log(`\nProposed verdict: ${verdict.toUpperCase()} — fake`);
