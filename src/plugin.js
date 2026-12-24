// agent-browser plugin protocol (agent-browser.plugin.v1) for Platinum browsers.
//
// agent-browser starts this program once per request, writes one JSON envelope
// to stdin and reads one JSON answer from stdout:
//   plugin.manifest  -> { manifest }
//   browser.launch   -> { browser: { cdpUrl, directPage, metadata, cleanup } }
//   browser.close    -> request is the `cleanup` object from launch
//   platinum.check   -> { data } (custom capability, run with `agent-browser plugin run`)

import { appendFileSync } from "node:fs";
import { Platinum, NotFoundError } from "@platinum-dev/sdk";
import {
  ConfigError,
  DEFAULTS,
  PACKAGE_NAME,
  PLUGIN_NAME,
  buildCreateOptions,
  describeCreateOptions,
  resolveApiKey,
  resolveBaseUrl,
  resolveSettings,
} from "./config.js";

export const PROTOCOL = "agent-browser.plugin.v1";
export const CAPABILITIES = Object.freeze(["browser.provider", "platinum.check"]);
const BROWSER_ID = /^brw_[0-9A-Za-z]{8,64}$/;

export function ok(body) {
  return { protocol: PROTOCOL, success: true, ...body };
}

export function fail(error) {
  return { protocol: PROTOCOL, success: false, error };
}

/** Replaces every known secret, and any WebSocket URL, in a message. */
export function makeScrubber(secrets) {
  const list = secrets.filter((s) => typeof s === "string" && s.length >= 6);
  return (text) => {
    let out = String(text);
    for (const secret of list) out = out.split(secret).join("[redacted]");
    return out.replace(/wss?:\/\/[^\s"'<>]+/g, "[redacted-url]");
  };
}

function messageOf(error) {
  if (error instanceof ConfigError) return error.message;
  if (error && typeof error === "object") {
    const parts = [];
    if (error.status) parts.push(String(error.status));
    if (error.code) parts.push(String(error.code));
    const head = parts.length ? `${parts.join(" ")}: ` : "";
    return `${head}${error.message ?? String(error)}`;
  }
  return String(error);
}

function makeLogger(env, scrub) {
  const path = env.PLATINUM_PLUGIN_LOG;
  if (!path) return () => {};
  return (event, fields = {}) => {
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields });
      appendFileSync(path, scrub(line) + "\n", { mode: 0o600 });
    } catch {
      // A log that cannot be written must never break a launch or a close.
    }
  };
}

function defaultCreateClient(opts) {
  return new Platinum(opts);
}

function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Deletes a browser. A browser that is already gone counts as deleted. */
export async function deleteBrowser(client, id) {
  try {
    const answer = await client.browsers.delete(id);
    return { browserId: id, status: answer?.status ?? "deleted" };
  } catch (error) {
    if (error instanceof NotFoundError || error?.status === 404) return { browserId: id, status: "not_found" };
    throw error;
  }
}

function closeTimeoutMs(env) {
  const value = Number(env.PLATINUM_CLOSE_TIMEOUT_SECONDS);
  const seconds = Number.isInteger(value) && value >= 1 && value <= 14 ? value : DEFAULTS.closeTimeoutSeconds;
  return seconds * 1000;
}

async function launch(request, ctx) {
  const { env, log, scrub } = ctx;
  const settings = resolveSettings(env);
  const token = resolveApiKey(env);
  const options = buildCreateOptions(settings, request);
  const client = ctx.createClient({
    apiUrl: settings.baseUrl,
    token,
    timeoutMs: settings.closeTimeoutSeconds * 1000,
    regionalRouting: false,
  });

  // One clock for the whole launch, shorter than agent-browser's 60 s plugin
  // timeout, and also stopped by SIGINT/SIGTERM/SIGHUP (ctx.signal).
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`launch did not finish within ${settings.launchTimeoutSeconds}s`)),
    settings.launchTimeoutSeconds * 1000,
  );
  const onShutdown = () => deadline.abort(new Error("plugin received a stop signal"));
  if (ctx.signal) {
    if (ctx.signal.aborted) onShutdown();
    else ctx.signal.addEventListener("abort", onShutdown, { once: true });
  }

  const started = Date.now();
  let browser;
  try {
    log("launch.start", { options: describeCreateOptions(options) });
    // No Idempotency-Key on purpose: if this process dies or aborts while the
    // create runs, the API stops the create and deletes the browser itself.
    browser = await client.browsers.create({ ...options, signal: deadline.signal });
    ctx.secrets.push(browser.cdp_url);
    const createMs = Date.now() - started;
    log("launch.created", { browserId: browser.id, region: browser.region, status: browser.status, createMs });
    if (deadline.signal.aborted) throw deadline.signal.reason;
    if (!browser.cdp_url) throw new Error("the API answered without a cdp_url");

    const metadata = {
      provider: "platinum",
      browserId: browser.id,
      region: browser.region ?? null,
      headful: Boolean(browser.headful),
      maxDurationMinutes: settings.maxDurationMinutes,
      expiresAt: browser.expires_at ?? null,
      createMs,
    };
    if (settings.liveView !== "off") {
      const ttlSeconds = Math.min(86400, Math.max(60, settings.maxDurationMinutes * 60));
      try {
        const link = await raceAbort(
          client.browsers.liveUrl(browser.id, { mode: settings.liveView, ttlSeconds }),
          deadline.signal,
        );
        ctx.secrets.push(link.url, link.cdp_url);
        metadata.liveViewUrl = link.url;
        metadata.liveViewMode = link.mode ?? settings.liveView;
      } catch (error) {
        if (deadline.signal.aborted) throw deadline.signal.reason;
        log("launch.live_view_failed", { browserId: browser.id, error: messageOf(error) });
      }
    }
    if (deadline.signal.aborted) throw deadline.signal.reason;

    log("launch.ok", { browserId: browser.id, totalMs: Date.now() - started });
    return {
      response: ok({
        browser: {
          cdpUrl: browser.cdp_url,
          directPage: false,
          metadata,
          cleanup: { browserId: browser.id },
        },
      }),
      ownedBrowserId: browser.id,
      client,
    };
  } catch (error) {
    const reason = deadline.signal.aborted ? deadline.signal.reason : error;
    log("launch.failed", { browserId: browser?.id ?? null, error: messageOf(reason) });
    if (browser?.id) {
      try {
        const result = await deleteBrowser(client, browser.id);
        log("launch.cleanup", result);
      } catch (cleanupError) {
        log("launch.cleanup_failed", { browserId: browser.id, error: messageOf(cleanupError) });
      }
    }
    return { response: fail(scrub(`Platinum launch failed: ${messageOf(reason)}`)) };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", onShutdown);
  }
}

async function close(request, ctx) {
  const { env, log } = ctx;
  const id = request && typeof request === "object" ? request.browserId : undefined;
  if (typeof id !== "string" || !BROWSER_ID.test(id)) {
    return { response: fail("browser.close needs the cleanup object from browser.launch ({ browserId })") };
  }
  // Close needs only the key and the API address: a bad launch option must
  // never stop a running browser from being deleted.
  const client = ctx.createClient({
    apiUrl: resolveBaseUrl(env),
    token: resolveApiKey(env),
    timeoutMs: closeTimeoutMs(env),
    regionalRouting: false,
  });
  const started = Date.now();
  const result = await deleteBrowser(client, id);
  log("close.ok", { ...result, ms: Date.now() - started });
  return { response: ok({ data: { ...result, ms: Date.now() - started } }) };
}

async function check(request, ctx) {
  const { env } = ctx;
  const settings = resolveSettings(env);
  const token = resolveApiKey(env);
  const session = typeof request?.session === "string" && request.session ? request.session : "default";
  const options = buildCreateOptions(settings, { session, launchOptions: {} });
  const client = ctx.createClient({
    apiUrl: settings.baseUrl,
    token,
    timeoutMs: settings.closeTimeoutSeconds * 1000,
    regionalRouting: false,
  });
  const limits = await client.browsers.limits();
  return {
    response: ok({
      data: {
        plugin: PACKAGE_NAME,
        apiUrl: settings.baseUrl,
        running: limits?.running ?? null,
        maxRunning: limits?.max_running ?? null,
        available: limits?.available ?? null,
        createOptions: describeCreateOptions(options),
        liveView: settings.liveView,
        launchTimeoutSeconds: settings.launchTimeoutSeconds,
      },
    }),
  };
}

function manifest() {
  return {
    response: ok({
      manifest: {
        name: PLUGIN_NAME,
        capabilities: [...CAPABILITIES],
        description: "Run agent-browser in Platinum cloud browsers (Chromium in a microVM)",
      },
    }),
  };
}

/**
 * Answers one protocol envelope. Returns `{ response, ownedBrowserId?, client? }`:
 * `ownedBrowserId` is set when a browser was created and handed to the caller,
 * so the caller can delete it if the answer cannot be delivered.
 */
export async function handle(input, options = {}) {
  const env = options.env ?? process.env;
  const secrets = [env.PLATINUM_API_KEY, env.PLATINUM_PROXY];
  try {
    const proxyUrl = new URL(env.PLATINUM_PROXY ?? "");
    if (proxyUrl.password) secrets.push(decodeURIComponent(proxyUrl.password), proxyUrl.password);
  } catch {
    // Not a URL: nothing more to hide.
  }
  const ctx = {
    env,
    secrets,
    signal: options.signal,
    createClient: options.createClient ?? defaultCreateClient,
    // Re-read the secret list on each call, so URLs minted during a launch are scrubbed too.
    scrub: (text) => makeScrubber(secrets)(text),
    log: null,
  };
  ctx.log = options.log ?? makeLogger(env, (text) => ctx.scrub(text));

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { response: fail("request must be a JSON object") };
  }
  if (input.protocol !== PROTOCOL) {
    return { response: fail("unsupported protocol") };
  }
  try {
    switch (input.type) {
      case "plugin.manifest":
        return manifest();
      case "browser.launch":
        return await launch(input.request, ctx);
      case "browser.close":
        return await close(input.request, ctx);
      case "platinum.check":
        return await check(input.request, ctx);
      default:
        return { response: fail(`unsupported request type: ${String(input.type).slice(0, 64)}`) };
    }
  } catch (error) {
    ctx.log("request.failed", { type: input.type, error: messageOf(error) });
    return { response: fail(ctx.scrub(messageOf(error))) };
  }
}
