import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_ID,
  CDP_URL,
  FAKE_KEY,
  envelope,
  launchRequest,
  pluginEnv,
  runPlugin,
  startFakeApi,
  waitFor,
} from "./helpers.js";

async function withApi(route, fn) {
  const api = await startFakeApi(route);
  try {
    await fn(api);
  } finally {
    await api.close();
  }
}

function assertNoSecrets(text) {
  assert.ok(!text.includes(FAKE_KEY), "the API key must never be written");
}

test("plugin.manifest names the plugin and its capabilities, without a key", async () => {
  const env = pluginEnv(null);
  delete env.PLATINUM_API_KEY;
  const { json, code } = await runPlugin(envelope("plugin.manifest", {}, "plugin.manifest"), env);
  assert.equal(code, 0);
  assert.deepEqual(json, {
    protocol: "agent-browser.plugin.v1",
    success: true,
    manifest: {
      name: "platinum",
      capabilities: ["browser.provider", "platinum.check"],
      description: "Run agent-browser in Platinum cloud browsers (Chromium in a microVM)",
    },
  });
});

test("another protocol version is refused in the v1 envelope", async () => {
  const { json, code } = await runPlugin({ protocol: "agent-browser.plugin.v2", type: "plugin.manifest" }, pluginEnv(null));
  assert.equal(code, 0);
  assert.equal(json.protocol, "agent-browser.plugin.v1");
  assert.equal(json.success, false);
});

test("unknown request types and invalid JSON are refused", async () => {
  const unknown = await runPlugin(envelope("captcha.solve"), pluginEnv(null));
  assert.equal(unknown.json.success, false);
  assert.match(unknown.json.error, /unsupported request type/);
  const garbage = await runPlugin(null, pluginEnv(null), { rawInput: "{not json" });
  assert.equal(garbage.json.success, false);
  assert.equal(garbage.code, 0);
});

test("browser.launch without a key fails before any request", async () => {
  await withApi(undefined, async (api) => {
    const env = pluginEnv(api);
    delete env.PLATINUM_API_KEY;
    const { json } = await runPlugin(envelope("browser.launch", launchRequest()), env);
    assert.equal(json.success, false);
    assert.match(json.error, /PLATINUM_API_KEY is not set/);
    assert.equal(api.requests.length, 0);
  });
});

test("browser.launch creates a capped, tagged browser and returns its CDP URL and cleanup", async () => {
  await withApi(undefined, async (api) => {
    const { json, stdout, code } = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api));
    assert.equal(code, 0);
    assert.equal(json.success, true);
    assert.equal(json.browser.cdpUrl, CDP_URL);
    assert.equal(json.browser.directPage, false);
    assert.deepEqual(json.browser.cleanup, { browserId: BROWSER_ID });
    assert.equal(json.browser.metadata.browserId, BROWSER_ID);
    assert.equal(json.browser.metadata.region, "eu-west");
    assert.equal(json.browser.metadata.maxDurationMinutes, 60);
    assert.equal(typeof json.browser.metadata.createMs, "number");
    assert.equal(json.browser.metadata.liveViewUrl, undefined, "live view is off by default");
    assertNoSecrets(stdout);

    assert.equal(api.requests.length, 1);
    const [create] = api.requests;
    assert.equal(create.method, "POST");
    assert.equal(create.path, "/v1/browsers");
    assert.equal(create.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(create.headers["idempotency-key"], undefined, "a create with no key is cleaned up by the API if we die");
    assert.deepEqual(create.body, {
      name: "agent-browser test-session",
      max_duration_minutes: 60,
      on_expire: "delete",
      idle_timeout_minutes: 0,
      headful: false,
      metadata: { created_by: "agent-browser-plugin-platinum", agent_browser_session: "test-session" },
    });
  });
});

test("browser.launch sends proxy, CAPTCHA and headful options only when asked", async () => {
  await withApi(undefined, async (api) => {
    const env = pluginEnv(api, {
      PLATINUM_PROXY: "managed",
      PLATINUM_PROXY_COUNTRY: "US",
      PLATINUM_CAPTCHA: "auto",
      PLATINUM_REGION: "us-east",
      PLATINUM_MAX_DURATION_MINUTES: "15",
    });
    const request = launchRequest({ launchOptions: { headed: true, engine: "chrome" } });
    const { json } = await runPlugin(envelope("browser.launch", request), env);
    assert.equal(json.success, true);
    const body = api.requests[0].body;
    assert.deepEqual(body.proxy, { type: "managed", country: "US" });
    assert.deepEqual(body.captcha, { solve: "auto", max_solves: 20, max_spend_usd: 0.05 });
    assert.equal(body.headful, true);
    assert.equal(body.region, "us-east");
    assert.equal(body.max_duration_minutes, 15);
  });
});

test("browser.launch with PLATINUM_LIVE_VIEW returns a view link that lasts as long as the browser", async () => {
  await withApi(undefined, async (api) => {
    const env = pluginEnv(api, { PLATINUM_LIVE_VIEW: "view", PLATINUM_MAX_DURATION_MINUTES: "30" });
    const { json } = await runPlugin(envelope("browser.launch", launchRequest()), env);
    assert.equal(json.success, true);
    assert.equal(json.browser.metadata.liveViewUrl, "https://live.example.test/view#link_secret_abcdef");
    assert.equal(json.browser.metadata.liveViewMode, "view");
    const live = api.requests.find((r) => r.path.endsWith("/live-url"));
    assert.equal(live.path, `/v1/browsers/${BROWSER_ID}/live-url`);
    assert.deepEqual(live.body, { mode: "view", ttl_seconds: 1800 });
  });
});

test("a failed live link does not fail the launch", async () => {
  const route = (entry) => (entry.path.endsWith("/live-url") ? { status: 500, body: { error: "boom" } } : undefined);
  await withApi(route, async (api) => {
    const { json } = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api, { PLATINUM_LIVE_VIEW: "view" }));
    assert.equal(json.success, true);
    assert.equal(json.browser.metadata.liveViewUrl, undefined);
    assert.ok(!api.requests.some((r) => r.method === "DELETE"));
  });
});

test("an API refusal fails the launch, and the key is scrubbed from the error", async () => {
  const route = (entry) =>
    entry.method === "POST"
      ? { status: 403, body: { error: "captcha_solving_not_enabled", message: `bad token ${FAKE_KEY}` } }
      : undefined;
  await withApi(route, async (api) => {
    const { json, stdout } = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api, { PLATINUM_CAPTCHA: "auto" }));
    assert.equal(json.success, false);
    assert.match(json.error, /403/);
    assertNoSecrets(stdout);
    assert.ok(!api.requests.some((r) => r.method === "DELETE"), "nothing was created, nothing to delete");
  });
});

test("a create that hangs is abandoned at the launch deadline, before agent-browser's 60 s kill", async () => {
  const route = (entry) => (entry.method === "POST" ? "hang" : undefined);
  await withApi(route, async (api) => {
    const { json, ms } = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api, { PLATINUM_LAUNCH_TIMEOUT_SECONDS: "1" }));
    assert.equal(json.success, false);
    assert.match(json.error, /within 1s/);
    assert.ok(ms < 5000, `took ${ms} ms`);
    await waitFor(() => api.requests[0].aborted);
  });
});

test("SIGTERM during the create aborts it and answers a failure", async () => {
  const route = (entry) => (entry.method === "POST" ? "hang" : undefined);
  await withApi(route, async (api) => {
    const result = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api), {
      onSpawn: (child) => waitFor(() => api.requests.length === 1).then(() => child.kill("SIGTERM")),
    });
    assert.equal(result.code, 0);
    assert.equal(result.json.success, false);
    assert.match(result.json.error, /stop signal/);
    await waitFor(() => api.requests[0].aborted);
    assert.ok(!api.requests.some((r) => r.method === "DELETE"));
  });
});

test("SIGTERM after the create deletes the browser it made", async () => {
  const route = (entry) => (entry.path.endsWith("/live-url") ? "hang" : undefined);
  await withApi(route, async (api) => {
    const result = await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api, { PLATINUM_LIVE_VIEW: "view" }), {
      onSpawn: (child) =>
        waitFor(() => api.requests.some((r) => r.path.endsWith("/live-url"))).then(() => child.kill("SIGTERM")),
    });
    assert.equal(result.json.success, false);
    const del = api.requests.find((r) => r.method === "DELETE");
    assert.ok(del, "the created browser must be deleted");
    assert.equal(del.path, `/v1/browsers/${BROWSER_ID}`);
  });
});

test("if agent-browser is gone when the answer is written, the browser is deleted", async () => {
  await withApi(undefined, async (api) => {
    await runPlugin(envelope("browser.launch", launchRequest()), pluginEnv(api), {
      onSpawn: (child) => child.stdout.destroy(),
    });
    await waitFor(() => api.requests.some((r) => r.method === "DELETE"));
    assert.equal(api.requests.find((r) => r.method === "DELETE").path, `/v1/browsers/${BROWSER_ID}`);
  });
});

test("browser.close deletes the browser named in the cleanup object", async () => {
  await withApi(undefined, async (api) => {
    const { json } = await runPlugin(envelope("browser.close", { browserId: BROWSER_ID }), pluginEnv(api));
    assert.equal(json.success, true);
    assert.equal(json.data.browserId, BROWSER_ID);
    assert.equal(json.data.status, "deleted");
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].method, "DELETE");
    assert.equal(api.requests[0].path, `/v1/browsers/${BROWSER_ID}`);
    assert.equal(api.requests[0].headers.authorization, `Bearer ${FAKE_KEY}`);
  });
});

test("browser.close of a browser that is already gone succeeds", async () => {
  const route = (entry) => (entry.method === "DELETE" ? { status: 404, body: { error: "not_found", message: "browser not found" } } : undefined);
  await withApi(route, async (api) => {
    const { json } = await runPlugin(envelope("browser.close", { browserId: BROWSER_ID }), pluginEnv(api));
    assert.equal(json.success, true);
    assert.equal(json.data.status, "not_found");
  });
});

test("browser.close reports a server error as a failure", async () => {
  const route = (entry) => (entry.method === "DELETE" ? { status: 500, body: { error: "internal", message: "boom" } } : undefined);
  await withApi(route, async (api) => {
    const { json } = await runPlugin(envelope("browser.close", { browserId: BROWSER_ID }), pluginEnv(api));
    assert.equal(json.success, false);
  });
});

test("browser.close refuses a cleanup object without a browser id", async () => {
  await withApi(undefined, async (api) => {
    for (const request of [{}, { browserId: "../../v1/sandboxes" }, { browserId: 42 }, null]) {
      const { json } = await runPlugin(envelope("browser.close", request), pluginEnv(api));
      assert.equal(json.success, false);
    }
    assert.equal(api.requests.length, 0);
  });
});

test("browser.close still deletes when a launch option is misconfigured", async () => {
  await withApi(undefined, async (api) => {
    const env = pluginEnv(api, { PLATINUM_PROXY: "bogus", PLATINUM_MAX_DURATION_MINUTES: "0" });
    const { json } = await runPlugin(envelope("browser.close", { browserId: BROWSER_ID }), env);
    assert.equal(json.success, true);
    assert.equal(api.requests[0].method, "DELETE");
  });
});

test("platinum.check reads the organization's browser limits and shows the create options", async () => {
  await withApi(undefined, async (api) => {
    const env = pluginEnv(api, { PLATINUM_PROXY: "http://me:hunter2secret@proxy.example.com:3128" });
    const { json, stdout } = await runPlugin(envelope("platinum.check", {}, "platinum.check"), env);
    assert.equal(json.success, true);
    assert.equal(json.data.running, 2);
    assert.equal(json.data.maxRunning, 10);
    assert.equal(json.data.createOptions.on_expire, "delete");
    assert.equal(json.data.createOptions.proxy.password, "[set]");
    assert.ok(!stdout.includes("hunter2secret"));
    assertNoSecrets(stdout);
    assert.equal(api.requests[0].path, "/v1/browsers/limits");
  });
});

test("PLATINUM_PLUGIN_LOG records the lifecycle without the key or any CDP URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abpp-"));
  const log = join(dir, "plugin.log");
  try {
    await withApi(undefined, async (api) => {
      const env = pluginEnv(api, { PLATINUM_PLUGIN_LOG: log, PLATINUM_LIVE_VIEW: "view" });
      await runPlugin(envelope("browser.launch", launchRequest()), env);
      await runPlugin(envelope("browser.close", { browserId: BROWSER_ID }), env);
    });
    const text = readFileSync(log, "utf8");
    assert.match(text, /launch\.created/);
    assert.match(text, /close\.ok/);
    assertNoSecrets(text);
    assert.ok(!text.includes("cdp_secret_123456"), "the CDP URL must not be logged");
    assert.ok(!text.includes("link_secret_abcdef"), "the live link must not be logged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
