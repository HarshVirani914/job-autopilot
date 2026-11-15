// Fake select: writes cv.content.yml, cover-letter.content.yml (when cover_letter) and
// decisions.md, using the provisional items proposed for this application.
import fs from 'node:fs';
import path from 'node:path';
import { die, frontMatter, provisional, start } from './fake.mjs';

const { appDir, app, fail } = start('select');
const jd = frontMatter(appDir);
if (!jd.start_date) die('job_posting.md: start_date is missing');
if (fail) die('fake select failure');
const prov = provisional().filter((i) => i.for_app === app);
const ids = ['techstaunch-api', ...prov.map((i) => i.id)];
fs.writeFileSync(path.join(appDir, 'cv.content.yml'), `meta: { lang: ${jd.cv_lang} }\nbullets: [${ids.join(', ')}]\n`);
if (jd.cover_letter) fs.writeFileSync(path.join(appDir, 'cover-letter.content.yml'), `meta: { lang: ${jd.cv_lang} }\ndate: "${jd.send_date}"\n`);
fs.writeFileSync(path.join(appDir, 'decisions.md'), '# Decisions\n\n## Angle\n\n**ai-engineering**\n');
console.log(`✓ angle ai-engineering; wrote cv.content.yml${jd.cover_letter ? ', cover-letter.content.yml' : ''}, decisions.md`);
