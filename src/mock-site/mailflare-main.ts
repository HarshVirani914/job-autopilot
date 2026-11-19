// Starts the fake Mailflare MCP server for the acceptance stack (issue #73), over the mock
// site's mailbox read through its inspection API.
//   MOCK_SITE_URL           the mock site's origin (default http://127.0.0.1:4319)
//   MOCK_MAILFLARE_PORT     where it listens (default 4320), MOCK_MAILFLARE_HOST (127.0.0.1)
//   MOCK_MAILFLARE_KEY      the bearer key it accepts (required: the pipeline's MAILFLARE_MCP_KEY)
//   MOCK_MAILFLARE_MAILBOXES comma-separated addresses the key may read (required)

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
