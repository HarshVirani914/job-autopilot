// Captures the review packet from the demo dashboard on port 6190: desktop at 1440x900,
// phones at a real emulated 390px viewport. Run from the repo root: node .impeccable/review/capture.mjs
import { chromium } from "playwright";

const out = new URL(".", import.meta.url).pathname;
const browser = await chromium.launch();
const shots = [
  ...["tonight", "needs-you", "pipeline", "history", "settings"].map((v) => ({ v, file: `desktop-${v}.png`, ctx: { viewport: { width: 1440, height: 900 } }, full: false })),
  ...["tonight", "needs-you"].map((v) => ({ v, file: `mobile-${v}.png`, ctx: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, full: true })),
];
for (const s of shots) {
  const context = await browser.newContext({ ...s.ctx, colorScheme: "dark", reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:6190/#${s.v}`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: out + s.file, fullPage: s.full });
  await context.close();
  console.log(s.file);
}
await browser.close();
