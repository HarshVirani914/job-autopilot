// Local models (issue #109, section 4): an endpoint on this machine needs no real key, and a
// browser night needs a long context, so init and doctor read the context the local server
// runs the model with (llama.cpp's /props, Ollama's /api/show) and warn when it is too small.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { modelContext } from "../src/review/settings.ts";
import { contextWarning, isLocalEndpoint, localContext, MIN_CONTEXT_TOKENS } from "../src/cli/probes.ts";

const server = (routes: Record<string, unknown>): typeof fetch =>
  (async (url: string | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`;
    return key in routes ? Response.json(routes[key]) : new Response("no", { status: 404 });
  }) as typeof fetch;

describe("local endpoints", () => {
  test("localhost, 127.x and ::1 are local; a provider and a LAN name are not", () => {
    for (const url of ["http://localhost:11434/v1", "http://127.0.0.1:8080/v1", "http://[::1]:8080/v1"]) assert.equal(isLocalEndpoint(url), true, url);
    for (const url of ["https://openrouter.ai/api/v1", "http://llm.internal:8080/v1", "not a url"]) assert.equal(isLocalEndpoint(url), false, url);
  });

  test("llama.cpp: the context comes from /props", async () => {
    const c = await localContext(server({ "GET /props": { default_generation_settings: { n_ctx: 8192 } } }), "http://localhost:8080/v1", "m");
    assert.deepEqual(c, { server: "llama.cpp", tokens: 8192 });
    assert.match(contextWarning(c, "m") ?? "", /-c 65536/);
    assert.equal(contextWarning({ server: "llama.cpp", tokens: 131072 }, "m"), null);
  });

  test("Ollama: num_ctx from the Modelfile, or none set, which warns", async () => {
    const set = await localContext(server({ "POST /api/show": { parameters: "temperature 0.7\nnum_ctx 4096\n" } }), "http://localhost:11434/v1", "qwen");
    assert.deepEqual(set, { server: "ollama", tokens: 4096 });
    assert.match(contextWarning(set, "qwen") ?? "", /PARAMETER num_ctx 65536/);
    const unset = await localContext(server({ "POST /api/show": { parameters: "temperature 0.7\n" } }), "http://localhost:11434/v1", "qwen");
    assert.deepEqual(unset, { server: "ollama", tokens: null });
    assert.match(contextWarning(unset, "qwen") ?? "", /no num_ctx set/);
    assert.equal(contextWarning({ server: "ollama", tokens: MIN_CONTEXT_TOKENS }, "qwen"), null);
  });

  test("a server that answers neither is unknown, with no warning", async () => {
    const c = await localContext(server({}), "http://localhost:9999/v1", "m");
    assert.deepEqual(c, { server: null, tokens: null });
    assert.equal(contextWarning(c, "m"), null);
  });
});

describe("Settings asks the model server", () => {
  const cfg = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-ctx-"));
    const envFile = join(dir, "autopilot.env");
    writeFileSync(envFile, "");
    return { searchPath: "", pipelinePath: "", envFile, env, launchAgents: dir, launcher: async () => ({ status: 0, output: "" }) };
  };
  const small = server({ "GET /props": { default_generation_settings: { n_ctx: 8192 } } });

  test("a local model with a small context is a warning; a large one, a provider and a silent server are not", async () => {
    const local = { AUTOPILOT_LISA_API: "http://localhost:8080/v1", AUTOPILOT_LISA_MODELS: "m" };
    assert.match((await modelContext(cfg(local), small)).warning ?? "", /-c 65536/);
    assert.equal((await modelContext(cfg(local), server({ "GET /props": { n_ctx: 131072 } }))).warning, null);
    assert.equal((await modelContext(cfg({ AUTOPILOT_LISA_API: "https://openrouter.ai/api/v1", AUTOPILOT_LISA_MODELS: "m" }), small)).warning, null);
    assert.equal((await modelContext(cfg(local), server({}))).warning, null);
    assert.equal((await modelContext(cfg({}), small)).warning, null);
  });
});
