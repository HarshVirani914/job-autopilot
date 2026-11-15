// Fake ATS check: passes when cv.pdf exists.
import fs from 'node:fs';
import path from 'node:path';
import { die, start } from './fake.mjs';

const { appDir, fail } = start('ats-check');
if (!fs.existsSync(path.join(appDir, 'cv.pdf'))) die('cv.pdf not found');
if (fail) die('cover-letter.pdf has 2 pages — must be exactly 1');
console.log('✓ ATS check passed (1 page(s), 3 bullets extracted intact, sections in order)');
