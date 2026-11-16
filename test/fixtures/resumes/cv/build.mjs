// Fake build: "renders" cv.pdf and, with a letter, cover-letter.html and
// cover-letter.pdf. The letter HTML has the markup of the real cover-letter template
// (salutation, body paragraphs, closing, signature); the PDFs are small valid PDFs.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { die, fakePdf, start } from './fake.mjs';

const { appDir, fail } = start('build');
if (!fs.existsSync(path.join(appDir, 'cv.content.yml'))) die('cv.content.yml not found');
if (fail) die('fake build failure');
fs.writeFileSync(path.join(appDir, 'cv.pdf'), fakePdf('cv'));
const letterFile = path.join(appDir, 'cover-letter.content.yml');
if (fs.existsSync(letterFile)) {
  const de = parse(fs.readFileSync(letterFile, 'utf8'))?.meta?.lang === 'de';
  const text = de
    ? {
        salutation: 'Sehr geehrte Damen und Herren,',
        body: ['Ihre Ausschreibung &amp; Ihr <strong>KI-Team</strong> haben mich überzeugt.', 'Ich kann ab sofort starten.'],
        closing: 'Mit freundlichen Grüßen',
      }
    : {
        salutation: 'Dear Sir or Madam,',
        body: [
          'Your posting for &lt;ML&gt; engineers &amp; your\n          <strong>agent platform</strong> caught my eye.',
          'I can start on 29 November 2026.',
        ],
        closing: 'Kind regards,',
      };
  const html = `<!doctype html>
<html lang="${de ? 'de' : 'en'}">
<body data-doc="cover-letter">
  <main>
    <header class="main-header"><h1 class="name">Harsh Virani</h1></header>
    <div class="letter-recipient"><span>Acme GmbH</span></div>
    <p class="letter-subject"><strong>Application</strong></p>
    <p class="letter-salutation">${text.salutation}</p>
    <div class="letter-body">
${text.body.map((p) => `        <p>${p}</p>`).join('\n      \n')}
    </div>
    <p class="letter-closing">${text.closing}</p>
    <p class="letter-signature">Harsh Virani</p>
  </main>
</body>
</html>
`;
  fs.writeFileSync(path.join(appDir, 'cover-letter.html'), html);
  fs.writeFileSync(path.join(appDir, 'cover-letter.pdf'), fakePdf('cover-letter'));
}
console.log('✓ built');
