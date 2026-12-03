// The smallest PDF that tests can tell apart: each page shows its marker. It owns the bytes only;
// where they are written is the test's business.

/**
 * A small valid PDF with one A4 page per marker; each page's content stream shows its
 * marker, so a test can tell the pages of a merged PDF apart. Objects: 1 catalog,
 * 2 page tree, 3 font, then a page and its content stream per marker.
 */
export function fakePdf(...markers: string[]): string {
  const pages = markers.map((_, i) => 4 + 2 * i);
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((p) => `${p} 0 R`).join(' ')}] /Count ${markers.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  markers.forEach((marker, i) => {
    const content = `BT /F1 12 Tf 72 720 Td (${marker}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${pages[i]! + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = '%PDF-1.7\n';
  const offsets: number[] = [];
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
