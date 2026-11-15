// The per-host limiter every discovery adapter fetches through (spec, "Rate limiting").
//
// Per host (host and port of the URL): at most `concurrency` requests at once, and
// request starts spaced 1/`requestsPerSecond` apart. A 403 or 429 is retried after a
// backoff (Retry-After when the host sends one, else the base delay doubled on each
// attempt, capped at the maximum); the backoff holds back every request to that host,
// not only the one refused. A bot-wall response (a challenge page, or an HTML page
// where the API answers JSON) stops the host for the rest of the run: later requests
// to it fail at once without reaching the network, so one blocked IP is not burned
// further. The stop lasts as long as the run's limiter; RunLimiters starts a fresh one
// for each run.

export interface HostLimits {
  concurrency: number;
  requestsPerSecond: number;
  /** Attempts per request, the first included, before a 403 or 429 is reported. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  timeoutMs: number;
}

export const DEFAULT_LIMITS: HostLimits = {
  concurrency: 2,
  requestsPerSecond: 2,
  maxAttempts: 3,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  timeoutMs: 30_000,
};

export interface JsonRequest {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  /** Sent as a JSON body. */
  json?: unknown;
}

/** A parsed JSON body, or why there is none. `status` is null when no response came. */
export type Fetched = { ok: true; body: unknown } | { ok: false; status: number | null; error: string };

interface HostState {
  active: number;
  /** Epoch ms before which no new request to the host may start. */
  nextStart: number;
  waiters: (() => void)[];
  stopped: boolean;
}

export class HostLimiter {
  limits: HostLimits;
  readonly #hosts = new Map<string, HostState>();

  constructor(limits: HostLimits = DEFAULT_LIMITS) {
    this.limits = limits;
  }

  /** Fetches `url` and parses its JSON body, within the host's limits. */
  async json(url: string, request: JsonRequest = {}): Promise<Fetched> {
    const host = new URL(url).host;
    const state = this.#state(host);
    const init: RequestInit = {
      method: request.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(request.json === undefined ? {} : { "content-type": "application/json" }),
        ...request.headers,
      },
      ...(request.json === undefined ? {} : { body: JSON.stringify(request.json) }),
    };

    for (let attempt = 1; ; attempt++) {
      if (state.stopped) return { ok: false, status: null, error: `host ${host} stopped for this run after a bot wall` };
      await this.#acquire(state);
      let res: Response;
      let body: string;
      try {
        res = await fetch(url, { ...init, signal: AbortSignal.timeout(this.limits.timeoutMs) });
        body = await res.text();
      } catch (error) {
        return { ok: false, status: null, error: `request failed: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        this.#release(state);
      }

      const wall = botWall(res, body);
      if (wall !== null) {
        state.stopped = true;
        return { ok: false, status: res.status, error: `bot wall at ${host}: ${wall} (HTTP ${res.status})` };
      }
      if (res.status === 403 || res.status === 429) {
        if (attempt >= this.limits.maxAttempts) {
          return { ok: false, status: res.status, error: `HTTP ${res.status} after ${attempt} attempts` };
        }
        const delay = Math.min(this.limits.maxDelayMs, retryAfterMs(res) ?? this.limits.baseDelayMs * 2 ** (attempt - 1));
        state.nextStart = Math.max(state.nextStart, Date.now() + delay);
        continue;
      }
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      try {
        return { ok: true, body: JSON.parse(body) };
      } catch {
        return { ok: false, status: res.status, error: "response is not JSON" };
      }
    }
  }

  /** Whether a bot wall stopped the host of `url` for this run. */
  stopped(url: string): boolean {
    return this.#hosts.get(new URL(url).host)?.stopped ?? false;
  }

  #state(host: string): HostState {
    let state = this.#hosts.get(host);
    if (!state) {
      state = { active: 0, nextStart: 0, waiters: [], stopped: false };
      this.#hosts.set(host, state);
    }
    return state;
  }

  async #acquire(state: HostState): Promise<void> {
    while (state.active >= this.limits.concurrency) {
      await new Promise<void>((resolve) => state.waiters.push(resolve));
    }
    state.active++;
    const now = Date.now();
    const start = Math.max(now, state.nextStart);
    state.nextStart = start + 1000 / this.limits.requestsPerSecond;
    if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
  }

  #release(state: HostState): void {
    state.active--;
    state.waiters.shift()?.();
  }
}

/** One limiter per run: a new run starts with every host open again. */
export class RunLimiters {
  #runId: string | null = null;
  #limiter: HostLimiter | null = null;

  for(runId: string, limits: HostLimits): HostLimiter {
    if (this.#limiter === null || this.#runId !== runId) {
      this.#runId = runId;
      this.#limiter = new HostLimiter(limits);
    } else {
      this.#limiter.limits = limits;
    }
    return this.#limiter;
  }
}

const CHALLENGE_MARKERS =
  /captcha|just a moment|checking your browser|attention required|are you a robot|access denied|incapsula|perimeterx|datadome|challenge-platform/i;

/** Why the response is a bot wall, or null when it is not one. */
function botWall(res: Response, body: string): string | null {
  if (res.headers.get("cf-mitigated")?.toLowerCase() === "challenge") return "Cloudflare challenge";
  const html = /html/i.test(res.headers.get("content-type") ?? "") || /^\s*<(!doctype|html)/i.test(body);
  if (!html) return null;
  if (res.ok) return "HTML page instead of JSON";
  if ([403, 429, 503].includes(res.status) && CHALLENGE_MARKERS.test(body)) return "challenge page";
  return null;
}

function retryAfterMs(res: Response): number | null {
  const value = res.headers.get("retry-after");
  if (value === null || value.trim() === "") return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}
