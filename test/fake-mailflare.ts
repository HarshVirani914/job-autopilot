// The fake Mailflare MCP server the verification and reply tests use; it lives in
// src/mock-site/mailflare.ts since the acceptance stack runs it too (issue #73).

export { FakeMailflare, HttpMailbox, type MailSource } from "../src/mock-site/mailflare.ts";
