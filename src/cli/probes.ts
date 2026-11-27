// Live checks that a setting works: the model endpoint answers, the mailbox signs in, the
// Mailflare key can only read. Each returns what it found and never a secret.

import type { MailSource } from "../accounts/mail.ts";

const TIMEOUT_MS = 20_000;

function base(api: string): string {
  return api.replace(/\/+$/, "");
}

/** The model ids the endpoint lists (GET /models), or the error. */
export async function listModels(fetcher: typeof fetch, api: string, key: string): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  try {
    const res = await fetcher(`${base(api)}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 401 || res.status === 403) return { ok: false, error: `the endpoint refused the key (HTTP ${res.status})` };
    if (!res.ok) return { ok: false, error: `GET /models answered HTTP ${res.status}` };
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
    return { ok: true, models: [...new Set(models)].sort() };
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
}

/** One tiny chat call to the model: proves the key, the model name and the route work. */
export async function pingModel(fetcher: typeof fetch, api: string, key: string, model: string): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  const started = Date.now();
  try {
    const res = await fetcher(`${base(api)}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 5 }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return { ok: false, error: `${model} answered HTTP ${res.status}: ${(await res.text()).slice(0, 160)}` };
    await res.json();
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
}

/** Signs in and searches for mail to the account address; no sender is accepted, so no mail is opened. */
export async function mailboxSignIn(source: MailSource, address: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const now = new Date();
  try {
    await source.find({ to: address, since: new Date(now.getTime() - 86_400_000), until: now, from: () => false });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
}

export interface KeyFinding {
  ok: boolean;
  message: string;
}

/**
 * The Mailflare key sees the account mailbox (and the user's own address, if allowed) and
 * nothing else, and is refused for drafting, organising, send review and calendar tools.
 */
export async function mailflareKey(fetcher: typeof fetch, url: string, key: string, mailbox: string, own: string): Promise<KeyFinding[]> {
  const out: KeyFinding[] = [];
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const res = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const json = text.trimStart().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop() ?? "{}";
    const msg = JSON.parse(json) as { error?: { message: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
    if (msg.error) throw new Error(msg.error.message);
    return msg.result ?? {};
  };
  const call = async (name: string, args: unknown) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: Boolean(r.isError), body: r.content?.[0]?.text ?? "" };
  };
  try {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "job-autopilot-doctor", version: "0" } });
    out.push({ ok: true, message: "Mailflare key accepted" });
    const boxes = await call("list_mailboxes", {});
    if (boxes.isError) {
      out.push({ ok: false, message: `list_mailboxes refused: the key needs "Read mail"` });
      return out;
    }
    const list = JSON.parse(boxes.body) as { id: string; address: string }[];
    const seen = list.map((b) => b.address.toLowerCase());
    const extra = seen.filter((a) => a !== mailbox.toLowerCase() && a !== own.toLowerCase());
    if (!seen.includes(mailbox.toLowerCase())) out.push({ ok: false, message: `the key does not see ${mailbox}` });
    else if (extra.length > 0) out.push({ ok: false, message: `the key also sees ${extra.join(", ")}; limit it to the account mailbox` });
    else out.push({ ok: true, message: `the key sees only ${seen.join(" and ")}` });
    const mailboxId = list[0]?.id;
    if (!mailboxId) return out;
    const mustDeny: [string, unknown][] = [
      ["draft_email", { mailboxId, to: "nobody@example.invalid", subject: "x", body: "x" }],
      ["mark_email_read", { mailboxId, emailId: "none", read: true }],
      ["request_send", { mailboxId, draftId: "none", expectedRevision: 1 }],
      ["get_schedule", { start: new Date().toISOString(), end: new Date(Date.now() + 86_400_000).toISOString() }],
    ];
    const allowed: string[] = [];
    for (const [name, args] of mustDeny) {
      try {
        const r = await call(name, args);
        if (!(r.isError && /Permission denied/.test(r.body))) allowed.push(name);
      } catch {
        // A tool the server does not offer is as good as refused.
      }
    }
    out.push(
      allowed.length
        ? { ok: false, message: `the key may also ${allowed.join(", ")}: recreate it with only "Read mail"` }
        : { ok: true, message: "the key can only read (drafting, organising, sending and calendar refused)" },
    );
  } catch (error) {
    out.push({ ok: false, message: `Mailflare MCP call failed: ${reason(error)}` });
  }
  return out;
}

function reason(error: unknown): string {
  const e = error as { name?: string; message?: string; cause?: { code?: string } };
  if (e?.name === "TimeoutError") return "no answer within the time limit";
  if (e?.cause?.code) return `${e.message} (${e.cause.code})`;
  return e?.message ?? String(error);
}

// --- Local models (Ollama, llama.cpp) --------------------------------------------------------

/** A browser night needs a long context: the pages, the form and the runbook are big. */
export const MIN_CONTEXT_TOKENS = 65_536;

/** An endpoint on this machine: it needs no real key, and its context is the user's to set. */
export function isLocalEndpoint(api: string): boolean {
  try {
    const host = new URL(api).hostname;
    return host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);
  } catch {
    return false;
  }
}

export interface LocalContext {
  server: "ollama" | "llama.cpp" | null;
  /** The context in tokens the model runs with; null when the server did not say. */
  tokens: number | null;
}

/**
 * The context a local server runs `model` with. llama.cpp's /props gives n_ctx (set with -c);
 * Ollama's /api/show lists `num_ctx` only when a Modelfile sets it, otherwise Ollama uses
 * its own default, which is small, so null means "not set, probably too small".
 */
export async function localContext(fetcher: typeof fetch, api: string, model: string): Promise<LocalContext> {
  let origin: string;
  try {
    origin = new URL(api).origin;
  } catch {
    return { server: null, tokens: null };
  }
  try {
    const props = await fetcher(`${origin}/props`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (props.ok) {
      const body = (await props.json()) as { default_generation_settings?: { n_ctx?: unknown }; n_ctx?: unknown };
      const n = body.default_generation_settings?.n_ctx ?? body.n_ctx;
      if (typeof n === "number") return { server: "llama.cpp", tokens: n };
    }
  } catch {
    // Not llama.cpp; try Ollama.
  }
  try {
    const show = await fetcher(`${origin}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (show.ok) {
      const body = (await show.json()) as { parameters?: unknown };
      const m = typeof body.parameters === "string" ? /^\s*num_ctx\s+(\d+)/m.exec(body.parameters) : null;
      return { server: "ollama", tokens: m ? Number(m[1]) : null };
    }
  } catch {
    // Neither server answered.
  }
  return { server: null, tokens: null };
}

/** The warning for a context that is too small or unknown, or null when it is fine (or not knowable). */
export function contextWarning(c: LocalContext, model: string): string | null {
  if (c.server === null) return null;
  if (c.tokens === null) {
    return `${model} has no num_ctx set, so Ollama uses its default, which is far below the ${MIN_CONTEXT_TOKENS / 1024}k a night needs: create a Modelfile with PARAMETER num_ctx ${MIN_CONTEXT_TOKENS} (ollama create ${model}-64k -f Modelfile).`;
  }
  if (c.tokens < MIN_CONTEXT_TOKENS) {
    return c.server === "llama.cpp"
      ? `llama-server runs with a context of ${c.tokens} tokens; a night needs ${MIN_CONTEXT_TOKENS / 1024}k or more: start it with -c ${MIN_CONTEXT_TOKENS}.`
      : `${model} runs with a context of ${c.tokens} tokens; a night needs ${MIN_CONTEXT_TOKENS / 1024}k or more: set PARAMETER num_ctx ${MIN_CONTEXT_TOKENS} in its Modelfile.`;
  }
  return null;
}
