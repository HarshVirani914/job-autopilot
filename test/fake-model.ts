// A fake the model endpoint: an OpenAI-compatible chat endpoint with scripted answers, injected
// outages and latency, so the model controller tests run against a real HTTP server.
//
// - Every POST answers a chat completion naming the requested model, after `delayMs`.
// - `down` makes every request fail: "503" answers 503, "drop" closes the connection.
// - script() queues answers (a status, an error message, a delay) that the next
//   requests get, one each, before the default answer.
// - A request with an image_url part to a model in `blind` (default main-model) answers
//   400 "image input is not supported", as fast-model does on the live server.
// - A request to a model in `missing` answers 400 {"detail":"Model not found"}, as the model endpoint
//   did for main-model after renaming its models (#83).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeAnswer {
  status: number;
  message?: string;
  retryAfter?: number;
  delayMs?: number;
}

export interface FakeRequest {
  method: string;
  path: string;
  model: string | null;
  authorization: string | null;
  hasImage: boolean;
  messages: unknown;
  /** The reasoning_effort the call asked for, or null. */
  effort: string | null;
}

export class FakeModel {
  readonly requests: FakeRequest[] = [];
  delayMs = 0;
  down: false | "503" | "drop" = false;
  readonly blind = new Set(["main-model"]);
  readonly missing = new Set<string>();
  /** Models that refuse reasoning_effort "high", as the endpoint's vision and fallback models do. */
  readonly noHigh = new Set<string>();
  #script: FakeAnswer[] = [];
  #server: Server | undefined;

  script(...answers: FakeAnswer[]): void {
    this.#script.push(...answers);
  }

  reset(): void {
    this.requests.length = 0;
    this.delayMs = 0;
    this.down = false;
    this.#script = [];
    this.blind.clear();
    this.blind.add("main-model");
    this.missing.clear();
    this.noHigh.clear();
  }

  async start(): Promise<string> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/api`;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = (raw ? JSON.parse(raw) : {}) as { model?: string; messages?: unknown; reasoning_effort?: string };
    const hasImage = JSON.stringify(body.messages ?? null).includes('"image_url"');
    this.requests.push({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      model: body.model ?? null,
      authorization: req.headers.authorization ?? null,
      hasImage,
      messages: body.messages ?? null,
      effort: body.reasoning_effort ?? null,
    });
    const json = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    };

    if (this.down === "drop") {
      req.socket.destroy();
      return;
    }
    if (this.down === "503") return json(503, { detail: "Service Unavailable" });

    if (req.method === "GET" && req.url === "/api/models") return json(200, { data: [{ id: "main-model" }, { id: "vision-model" }] });

    if (body.model && this.missing.has(body.model)) return json(400, { detail: "Model not found" });
    if (body.model && this.noHigh.has(body.model) && body.reasoning_effort === "high") {
      return json(400, { error: { message: "Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.", type: "BadRequestError", param: null, code: 400 } });
    }

    const scripted = this.#script.shift();
    const delay = scripted?.delayMs ?? this.delayMs;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (res.destroyed) return;
    if (scripted && scripted.status !== 200) {
      const headers: Record<string, string> = scripted.retryAfter === undefined ? {} : { "retry-after": String(scripted.retryAfter) };
      return json(scripted.status, { detail: scripted.message ?? `HTTP ${scripted.status}` }, headers);
    }
    if (hasImage && body.model && this.blind.has(body.model)) {
      return json(400, { detail: `Model ${body.model}: image input is not supported` });
    }
    json(200, {
      id: "chatcmpl-fake",
      object: "chat.completion",
      model: body.model ?? null,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
    });
  }
}
