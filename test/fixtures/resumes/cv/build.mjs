// Fake build: "renders" cv.pdf and, with a letter, cover-letter.pdf.
import fs from 'node:fs';
import path from 'node:path';
import { die, start } from './fake.mjs';

const { appDir, fail } = start('build');
if (!fs.existsSync(path.join(appDir, 'cv.content.yml'))) die('cv.content.yml not found');
if (fail) die('fake build failure');
fs.writeFileSync(path.join(appDir, 'cv.pdf'), '%PDF-1.7 fake cv\n');
if (fs.existsSync(path.join(appDir, 'cover-letter.content.yml'))) fs.writeFileSync(path.join(appDir, 'cover-letter.pdf'), '%PDF-1.7 fake letter\n');
console.log('✓ built');
