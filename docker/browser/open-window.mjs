// Opens Chrome on the virtual display once Playwright MCP is up. Playwright launches
// Chrome lazily on its first browser command, so without this noVNC shows a black screen
// until the agent first browses, and Harsh has nowhere to sign in to the job boards.
// The MCP session is left open on purpose: the browser context is shared and persists.
const url = "http://localhost:8931/mcp";
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function post(body, session) {
  return fetch(url, {
    method: "POST",
    headers: session ? { ...headers, "mcp-session-id": session } : headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

for (let attempt = 0; attempt < 60; attempt++) {
  try {
    const init = await post({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "open-window", version: "1" } },
    });
    const session = init.headers.get("mcp-session-id");
    if (!init.ok || !session) throw new Error(`initialize: HTTP ${init.status}`);
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
    const nav = await post({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "browser_navigate", arguments: { url: "about:blank" } },
    }, session);
    if (!nav.ok) throw new Error(`browser_navigate: HTTP ${nav.status}`);
    console.log("browser window opened");
    process.exit(0);
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (attempt === 59) {
      console.error(`could not open the browser window: ${error.message}`);
      process.exit(1);
    }
  }
}
