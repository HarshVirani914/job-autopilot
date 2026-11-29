// Starts the fake Mailflare MCP server for the acceptance stack, over the mock site's mailbox read
// through its inspection API. Settings: see docs/reference.md.

import { FakeMailflare, HttpMailbox } from "./mailflare.ts";

const key = process.env["MOCK_MAILFLARE_KEY"] ?? "";
const mailboxes = (process.env["MOCK_MAILFLARE_MAILBOXES"] ?? "").split(",").map((a) => a.trim()).filter(Boolean);
if (key === "" || mailboxes.length === 0) {
  console.error("mailflare: set MOCK_MAILFLARE_KEY and MOCK_MAILFLARE_MAILBOXES");
  process.exit(1);
}
const site = process.env["MOCK_SITE_URL"] ?? "http://127.0.0.1:4319";
const mailflare = new FakeMailflare(new HttpMailbox(site), mailboxes, { key });
await mailflare.start(Number(process.env["MOCK_MAILFLARE_PORT"] ?? 4320), process.env["MOCK_MAILFLARE_HOST"] ?? "127.0.0.1");
console.log(`Fake Mailflare on ${mailflare.url}, reading ${site}/__mock/mailbox for ${mailboxes.join(", ")}`);

const stop = (): void => {
  void mailflare.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
