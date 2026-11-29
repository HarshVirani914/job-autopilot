// The fake Mailflare MCP server the verification and reply tests use. It lives in src/mock-site/mailflare.ts
// because the acceptance stack runs it too.

export { FakeMailflare, HttpMailbox, type MailSource } from "../src/mock-site/mailflare.ts";
