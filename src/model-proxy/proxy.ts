// The model proxy: the OpenAI-compatible endpoint the agent harness uses as its model
// provider. Every model call goes through it to the model endpoint, so the controller sees each
// call's latency and errors, and the policy holds whatever the harness is:
//
// - each call to the model endpoint is given up after 300 s;
// - while the model endpoint is down a call waits for it to recover (up to 240 s, inside the
//   harness's own 300 s timeout) and is then sent again, or answered 503 with
//   Retry-After when the model endpoint is still down;
// - every call goes to the working model of a model chain (models.ts): the vision chain
//   when it names a vision model, the text chain otherwise; a model the endpoint says does not
//   exist is skipped for the rest of the run (#83), and when no model in the text chain
//   exists the model endpoint counts as down;
// - an image in a tool result moves into a user message (images.ts): the model endpoint shows the model
//   none inside a tool message;
// - a call with an image that the text model refuses is sent again to the vision model;
// - the model key is added here, so the harness never holds it;
// - the token use the model endpoint reports with each answer is counted for the run summary (#25).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import type { Clock } from "./clock.ts";
import { classify, type ModelController, type Outcome } from "./controller.ts";
import { pageRequestRefusal } from "../pipeline/loopback.ts";
import { isModelNotFound, type ModelChain } from "./models.ts";
import { dropToolImages, liftToolImages } from "./images.ts";

export interface ModelUpstream {
  /** Base URL the request path is appended to, for example https://model.example/api. */
  api: string;
  key: string | null;
  models: ModelChain;
  visionModels: ModelChain;
}

/** Why the model endpoint counts as down when no model in a chain exists. */
export function noModelError(chain: ModelChain): string {
  return `no model in the chain exists on the model endpoint (Model not found: ${chain.models.join(", ")})`;
}

/**
 * The small request the warm-up and the outage checks send. It tries the text chain from
 * its first model, so a model that is back is used again, and settles on the first that
 * exists; when none does, the model endpoint counts as down.
 */
export function probeModel(upstream: ModelUpstream, clock: Clock, timeoutMs: number): () => Promise<Outcome> {
  return async () => {
    const chain = upstream.models;
    chain.reset();
    for (let model = chain.active; model !== null; model = chain.notFound(model)) {
      const started = clock.now();
      try {
        const res = await fetch(`${upstream.api}/chat/completions`, {
          method: "POST",
          headers: upstreamHeaders(upstream, { "content-type": "application/json" }),
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Reply with OK." }],
            max_tokens: 5,
            stream: false,
          }),
          signal: clock.timeout(timeoutMs),
        });
        const text = await res.text();
        if (isModelNotFound(res.status, text)) continue;
        chain.use(model);
        return outcomeOf(res.status, clock.now() - started);
      } catch (error) {
        return { kind: "down", error: failure(error) };
      }
    }
    return { kind: "down", error: noModelError(chain) };
  };
}

export class ModelProxy {
  readonly #controller: ModelController;
  readonly #upstream: ModelUpstream;
  #server: Server | undefined;
  #url: string | null = null;
  readonly #onUsage: ((usage: TokenUsage) => void) | null;
  /** The reasoning effort each model takes in place of the one the agent asks for, learnt from its 400s. */
  readonly #efforts = new Map<string, string>();

  constructor(controller: ModelController, upstream: ModelUpstream, onUsage: ((usage: TokenUsage) => void) | null = null) {
    this.#controller = controller;
    this.#upstream = upstream;
    this.#onUsage = onUsage;
  }

  /** The proxy's base URL once it listens, for the harness's provider setting. */
  get url(): string | null {
    return this.#url;
  }

  async listen(port: number, host: string): Promise<string> {
    const server = createServer((req, res) => {
      const refusal = pageRequestRefusal(req, host, (server.address() as AddressInfo).port);
      if (refusal !== null) {
        res.writeHead(403, { "content-type": "text/plain" }).end(refusal);
        return;
      }
      this.#handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) sendJson(res, 502, { error: { message: failure(error), type: "proxy_error" } });
        else res.destroy();
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
    const address = server.address() as AddressInfo;
    this.#url = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
    return this.#url;
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const c = this.#controller;
    const arrived = c.clock.now();
    const deadline = arrived + c.policy.holdMs;
    const body = await readBody(req);
    const path = req.url ?? "/";
    const method = req.method ?? "GET";
    const headers = upstreamHeaders(this.#upstream, pick(req, ["content-type", "accept"]));

    // Anything but a model call (for example GET /models) is passed through untouched.
    if (method !== "POST") {
      const upstream = await this.#send(method, path, headers, null);
      if (upstream instanceof Error) return sendJson(res, 502, { error: { message: failure(upstream), type: "model_unreachable" } });
      return pipe(upstream, res);
    }

    const request = parseRequest(body);
    const asSent = request?.messages;
    if (request) request.messages = liftToolImages(asSent) as typeof request.messages;
    let screenshots = request !== null && request.messages !== asSent;
    let chain = request && this.#upstream.visionModels.has(String(request.model)) ? this.#upstream.visionModels : this.#upstream.models;
    for (;;) {
      if (!(await c.waitUntilUp(deadline))) return this.#sendDown(res);
      const model = chain.active;
      if (model === null) {
        // Screenshots from the history must not stop the agent: it goes on without seeing them.
        // A call with no image at all (Hermes falls back to the vision model after a slow
        // answer, text calls included) needs no vision model either.
        if (request && chain === this.#upstream.visionModels && (screenshots || !hasImage(request))) {
          request.messages = dropToolImages(asSent) as typeof request.messages;
          request.model = this.#upstream.models.models[0] as string;
          screenshots = false;
          chain = this.#upstream.models;
          continue;
        }
        return this.#noModel(res, chain);
      }
      // A reasoning effort this model refused before is sent as the one it accepts.
      const effort = request ? this.#efforts.get(model) : undefined;
      const payload = request
        ? Buffer.from(JSON.stringify({ ...request, model, ...(effort && request["reasoning_effort"] !== undefined ? { reasoning_effort: effort } : {}) }))
        : body;
      const started = c.clock.now();
      const upstream = await this.#attempt(path, headers, payload);
      if (!upstream) {
        if (c.clock.now() < deadline) continue;
        return this.#sendDown(res);
      }
      const kind = classify(upstream.status);
      if (kind === "ok") {
        return pipe(upstream, res, (completed, error, tail) => {
          c.observe(completed ? { kind: "ok", latencyMs: c.clock.now() - started } : { kind: "down", error: error ?? "stream broke" });
          const usage = completed && tail ? usageIn(tail) : null;
          if (usage) this.#onUsage?.(usage);
        });
      }
      const text = await upstream.text();
      // the endpoint's models differ in the reasoning efforts they take (the vision and fallback
      // models refuse "high" and name what they accept): the nearest accepted one, for this
      // call and every later call to that model.
      const accepted = request && request["reasoning_effort"] !== undefined && !this.#efforts.has(model) ? acceptedEffort(upstream.status, text, String(request["reasoning_effort"])) : null;
      if (accepted) {
        this.#efforts.set(model, accepted);
        continue;
      }
      // A model the model endpoint does not have: the next one in the chain, for this call and the rest of the run.
      if (request && isModelNotFound(upstream.status, text)) {
        chain.notFound(model);
        continue;
      }
      // An image the text model cannot read goes to the vision chain; anything else goes
      // back to the caller as the model endpoint said it.
      if (upstream.status !== 429 && chain !== this.#upstream.visionModels && request && wantsVision(request, text)) {
        c.countFallback();
        chain = this.#upstream.visionModels;
        continue;
      }
      c.observe(kind === "busy" ? { kind, status: upstream.status } : { kind: "rejected", status: upstream.status });
      res.writeHead(upstream.status, responseHeaders(upstream)).end(text);
      return;
    }
  }

  /**
   * Every model in `chain` was not found. For text calls the model endpoint counts as down (the checks
   * go on, and a model that comes back ends the outage); an image call gets a clear error
   * so the agent can go on without the image.
   */
  #noModel(res: ServerResponse, chain: ModelChain): void {
    if (chain === this.#upstream.visionModels) {
      return sendJson(res, 400, {
        error: {
          message: `No vision model is available on the model endpoint (Model not found: ${chain.models.join(", ")}); this call cannot read images. Go on without the image.`,
          type: "vision_model_unavailable",
        },
      });
    }
    this.#controller.observe({ kind: "down", error: noModelError(chain) });
    return this.#sendDown(res);
  }

  /** One call to the model endpoint. Null when the model endpoint did not answer or answered with a gateway error (it is down). */
  async #attempt(path: string, headers: Record<string, string>, body: Buffer): Promise<Response | null> {
    const upstream = await this.#send("POST", path, headers, body);
    if (upstream instanceof Error) {
      this.#controller.observe({ kind: "down", error: failure(upstream) });
      return null;
    }
    if (classify(upstream.status) === "down") {
      this.#controller.observe({ kind: "down", error: `HTTP ${upstream.status}` });
      await upstream.body?.cancel();
      return null;
    }
    return upstream;
  }

  async #send(method: string, path: string, headers: Record<string, string>, body: Buffer | null): Promise<Response | Error> {
    try {
      return await fetch(`${this.#upstream.api}${path}`, {
        method,
        headers,
        ...(body === null ? {} : { body }),
        signal: this.#controller.clock.timeout(this.#controller.policy.callTimeoutMs),
      });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  #sendDown(res: ServerResponse): void {
    const c = this.#controller;
    const wait = Math.max(1, Math.ceil((c.nextCheckInMs ?? c.policy.backoffBaseMs) / 1000));
    res.setHeader("retry-after", String(wait));
    sendJson(res, 503, {
      error: { message: `The model endpoint is down (${c.snapshot().outage?.lastError ?? "no answer"}); the pipeline paused the queue.`, type: "model_down" },
    });
  }
}

interface ChatRequest {
  model?: unknown;
  messages?: unknown;
  [key: string]: unknown;
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

/**
 * When the model endpoint refused the reasoning effort `asked` and named the ones it takes ("Unexpected
 * reasoning effort high. Supported types are xhigh (default), medium, and low."), the
 * accepted one nearest to it, the stronger one on a tie; otherwise null.
 */
export function acceptedEffort(status: number, text: string, asked: string): string | null {
  if (status !== 400) return null;
  const m = /Unexpected reasoning effort[^.]*\.\s*Supported types are ([^.]+)/i.exec(text);
  if (!m?.[1]) return null;
  const offered = [...(m[1] as string).matchAll(/[a-z]+/gi)].map((x) => (x[0] as string).toLowerCase()).filter((e) => EFFORTS.includes(e));
  if (offered.length === 0 || offered.includes(asked)) return null;
  const at = EFFORTS.indexOf(asked);
  if (at < 0) return offered[0] as string;
  return [...offered].sort((a, b) => Math.abs(EFFORTS.indexOf(a) - at) - Math.abs(EFFORTS.indexOf(b) - at) || EFFORTS.indexOf(b) - EFFORTS.indexOf(a))[0] as string;
}

/** The model call's JSON body, or null when it is not a JSON object. */
function parseRequest(body: Buffer): ChatRequest | null {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ChatRequest) : null;
  } catch {
    return null;
  }
}

/** Whether the model endpoint refused the request for an image it carries. */
function wantsVision(request: ChatRequest, errorText: string): boolean {
  return /image|vision|multimodal/i.test(errorText) && hasImage(request);
}

function hasImage(request: ChatRequest): boolean {
  return JSON.stringify(request.messages ?? null).includes('"image_url"');
}

function outcomeOf(status: number, latencyMs: number): Outcome {
  const kind = classify(status);
  if (kind === "ok") return { kind, latencyMs };
  if (kind === "down") return { kind, error: `HTTP ${status}` };
  return { kind, status };
}

function upstreamHeaders(upstream: ModelUpstream, base: Record<string, string>): Record<string, string> {
  return upstream.key ? { ...base, authorization: `Bearer ${upstream.key}` } : base;
}

function pick(req: IncomingMessage, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

function responseHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["content-type", "cache-control", "retry-after"]) {
    const value = res.headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

const TAIL_BYTES = 16 * 1024;

/**
 * The last usage object in an answer's tail: an OpenAI-style chat completion ends with
 * it, and a stream sends it in its last chunk. Null when the answer has none.
 */
export function usageIn(tail: string): TokenUsage | null {
  const all = [...tail.matchAll(/"usage"\s*:\s*(\{[^{}]*\})/g)];
  const last = all.at(-1)?.[1];
  if (!last) return null;
  try {
    const u = JSON.parse(last) as Record<string, unknown>;
    const n = (k: string): number => (typeof u[k] === "number" && Number.isFinite(u[k]) ? Math.max(0, Math.round(u[k])) : 0);
    const prompt = n("prompt_tokens");
    const completion = n("completion_tokens");
    return { promptTokens: prompt, completionTokens: completion, totalTokens: n("total_tokens") || prompt + completion };
  } catch {
    return null;
  }
}

/**
 * Streams the endpoint's answer to the caller; `done` learns whether it arrived whole, with the
 * answer's last 16 KiB (where the token use is).
 */
function pipe(upstream: Response, res: ServerResponse, done?: (completed: boolean, error?: string, tail?: string) => void): void {
  res.writeHead(upstream.status, responseHeaders(upstream));
  if (!upstream.body) {
    res.end();
    done?.(true);
    return;
  }
  let tail = Buffer.alloc(0);
  const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream<Uint8Array>);
  stream.on("data", (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
  });
  stream.on("error", (error) => {
    done?.(false, failure(error));
    res.destroy();
  });
  stream.on("end", () => done?.(true, undefined, tail.toString("utf8")));
  stream.pipe(res);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function failure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timed out";
    const cause = (error as { cause?: { code?: unknown } }).cause;
    if (cause && typeof cause.code === "string") return `${error.message} (${cause.code})`;
    return error.message;
  }
  return String(error);
}
