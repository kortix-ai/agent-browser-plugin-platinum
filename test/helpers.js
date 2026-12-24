// Test helpers: a fake Platinum API on a loopback port, and a runner that
// starts the plugin exactly as agent-browser does (one envelope on stdin).

import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const BIN = fileURLToPath(new URL("../bin/agent-browser-plugin-platinum.js", import.meta.url));
export const FAKE_KEY = "pt_test_key_0123456789abcdef";
export const BROWSER_ID = "brw_01TESTBROWSER00000000000001";
export const CDP_URL = `wss://cdp.example.test/devtools/browser/abc?token=cdp_secret_123456`;

export function envelope(type, request = {}, capability = "browser.provider") {
  return { protocol: "agent-browser.plugin.v1", type, capability, request };
}

export function launchRequest(overrides = {}) {
  return {
    provider: "platinum",
    session: "test-session",
    launchOptions: { headed: false, engine: "chrome", userAgent: null, colorScheme: null },
    ...overrides,
  };
}

function defaultRoute(entry) {
  const { method, path } = entry;
  if (method === "POST" && path === "/v1/browsers") {
    return {
      status: 201,
      body: {
        id: BROWSER_ID,
        status: "running",
        region: "eu-west",
        headful: Boolean(entry.body?.headful),
        cdp_url: CDP_URL,
        cdp_url_expires_at: "2030-01-01T01:00:00.000Z",
        expires_at: "2030-01-01T01:00:00.000Z",
      },
    };
  }
  if (method === "DELETE" && path.startsWith("/v1/browsers/")) {
    return { status: 200, body: { id: path.split("/")[3], status: "deleted" } };
  }
  if (method === "POST" && path.endsWith("/live-url")) {
    return {
      status: 200,
      body: {
        id: "lvl_01TESTLINK",
        mode: entry.body?.mode ?? "view",
        url: "https://live.example.test/view#link_secret_abcdef",
        cdp_url: "wss://live.example.test/cdp?link=link_secret_abcdef",
        screen_url: null,
        expires_at: "2030-01-01T01:00:00.000Z",
      },
    };
  }
  if (method === "GET" && path === "/v1/browsers/limits") {
    return { status: 200, body: { running: 2, max_running: 10, available: 8 } };
  }
  return { status: 404, body: { error: "not_found", message: "no such route" } };
}

/**
 * `route(entry)` returns `{ status, body, delayMs }`, `"hang"` (never answer),
 * or undefined to use the default answer.
 */
export async function startFakeApi(route = () => undefined) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
      aborted: false,
    };
    requests.push(entry);
    res.on("close", () => {
      if (!res.writableFinished) entry.aborted = true;
    });
    const answer = route(entry) ?? defaultRoute(entry);
    if (answer === "hang") return;
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body ?? {}));
    };
    if (answer.delayMs) setTimeout(send, answer.delayMs);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A clean environment: nothing from the developer's shell leaks into a test. */
export function pluginEnv(api, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PLATINUM_API_KEY: FAKE_KEY,
    PLATINUM_BASE_URL: api ? api.url : "https://api.example.test",
    ...extra,
  };
}

/**
 * Runs the plugin once. `onSpawn(child)` can send signals or close pipes.
 * Resolves with the parsed answer, the raw stdout, the exit code and the time taken.
 */
export function runPlugin(input, env, { onSpawn, rawInput } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [BIN], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      let json = null;
      try {
        json = stdout ? JSON.parse(stdout) : null;
      } catch {
        json = null;
      }
      resolve({ json, stdout, stderr, code, signal, ms: Date.now() - started });
    });
    child.stdin.end(rawInput ?? JSON.stringify(input));
    if (onSpawn) onSpawn(child);
  });
}

export function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 10);
    };
    tick();
  });
}
