// Turns the environment and an agent-browser launch request into a Platinum
// browser create body. Pure functions, no I/O, so they are easy to test.

export const PLUGIN_NAME = "platinum";
export const PACKAGE_NAME = "agent-browser-plugin-platinum";
export const DEFAULT_BASE_URL = "https://api.platinum.dev";

export const DEFAULTS = Object.freeze({
  maxDurationMinutes: 60,
  idleTimeoutMinutes: 0,
  launchTimeoutSeconds: 50,
  closeTimeoutSeconds: 10,
  captchaMaxSolves: 20,
  captchaMaxSpendUsd: 0.05,
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function raw(env, name) {
  const value = env[name];
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed === "" ? undefined : trimmed;
}

function bool(env, name, fallback) {
  const value = raw(env, name);
  if (value === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function int(env, name, fallback, min, max) {
  const value = raw(env, name);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new ConfigError(`${name} must be a whole number`);
  const n = Number(value);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

function num(env, name, fallback, min, max) {
  const value = raw(env, name);
  if (value === undefined) return fallback;
  if (!/^\d+(\.\d+)?$/.test(value)) throw new ConfigError(`${name} must be a number`);
  const n = Number(value);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

function oneOf(env, name, fallback, allowed) {
  const value = raw(env, name);
  if (value === undefined) return fallback;
  const lower = value.toLowerCase();
  if (!allowed.includes(lower)) throw new ConfigError(`${name} must be one of: ${allowed.join(", ")}`);
  return lower;
}

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/** The API origin. HTTPS only, except a loopback address for local testing. */
export function resolveBaseUrl(env) {
  const value = raw(env, "PLATINUM_BASE_URL") ?? DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("PLATINUM_BASE_URL is not a valid URL");
  }
  if (url.username || url.password) throw new ConfigError("PLATINUM_BASE_URL must not contain credentials");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new ConfigError("PLATINUM_BASE_URL must use https");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function resolveApiKey(env) {
  const key = raw(env, "PLATINUM_API_KEY");
  if (!key) throw new ConfigError("PLATINUM_API_KEY is not set");
  return key;
}

function resolveProxy(env) {
  const value = raw(env, "PLATINUM_PROXY");
  const country = raw(env, "PLATINUM_PROXY_COUNTRY");
  if (country !== undefined && !/^[A-Za-z]{2}$/.test(country)) {
    throw new ConfigError("PLATINUM_PROXY_COUNTRY must be a two-letter country code");
  }
  if (value === undefined || /^(none|off|false|0)$/i.test(value)) {
    if (country !== undefined) throw new ConfigError("PLATINUM_PROXY_COUNTRY needs PLATINUM_PROXY");
    return undefined;
  }
  if (/^(managed|residential)$/i.test(value)) {
    return country ? { type: "managed", country: country.toUpperCase() } : { type: "managed" };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("PLATINUM_PROXY must be managed, none, or a proxy URL");
  }
  if (!["http:", "https:", "socks5:"].includes(url.protocol) || !url.hostname || !url.port) {
    throw new ConfigError("PLATINUM_PROXY must be an http://, https:// or socks5:// URL with a host and port");
  }
  const proxy = { server: `${url.protocol}//${url.host}` };
  if (url.username) proxy.username = decodeURIComponent(url.username);
  if (url.password) proxy.password = decodeURIComponent(url.password);
  if (country) proxy.country = country.toUpperCase();
  return proxy;
}

function resolveCaptcha(env) {
  const solve = oneOf(env, "PLATINUM_CAPTCHA", "off", ["off", "auto", "manual"]);
  const maxSolves = int(env, "PLATINUM_CAPTCHA_MAX_SOLVES", DEFAULTS.captchaMaxSolves, 1, 100000);
  const maxSpend = num(env, "PLATINUM_CAPTCHA_MAX_SPEND_USD", DEFAULTS.captchaMaxSpendUsd, 0.001, 10000);
  if (solve === "off") return undefined;
  return { solve, max_solves: maxSolves, max_spend_usd: maxSpend };
}

/** Everything the plugin reads from the environment, validated. No secrets are returned. */
export function resolveSettings(env) {
  const region = raw(env, "PLATINUM_REGION");
  if (region !== undefined && !/^[a-z0-9-]{2,32}$/.test(region)) {
    throw new ConfigError("PLATINUM_REGION must look like eu-west or us-east");
  }
  const profileId = raw(env, "PLATINUM_PROFILE_ID");
  if (profileId !== undefined && !/^bpf_[0-9A-Za-z]+$/.test(profileId)) {
    throw new ConfigError("PLATINUM_PROFILE_ID must be a saved profile id (bpf_...)");
  }
  return {
    baseUrl: resolveBaseUrl(env),
    region,
    headful: bool(env, "PLATINUM_HEADFUL", false),
    maxDurationMinutes: int(env, "PLATINUM_MAX_DURATION_MINUTES", DEFAULTS.maxDurationMinutes, 1, 10080),
    idleTimeoutMinutes: int(env, "PLATINUM_IDLE_TIMEOUT_MINUTES", DEFAULTS.idleTimeoutMinutes, 0, 43200),
    proxy: resolveProxy(env),
    captcha: resolveCaptcha(env),
    clickTurnstile: bool(env, "PLATINUM_CLICK_TURNSTILE", false),
    cdpAccess: oneOf(env, "PLATINUM_CDP_ACCESS", "full", ["full", "restricted"]),
    profileId,
    liveView: oneOf(env, "PLATINUM_LIVE_VIEW", "off", ["off", "view", "control"]),
    browserName: raw(env, "PLATINUM_BROWSER_NAME"),
    launchTimeoutSeconds: int(env, "PLATINUM_LAUNCH_TIMEOUT_SECONDS", DEFAULTS.launchTimeoutSeconds, 1, 55),
    closeTimeoutSeconds: int(env, "PLATINUM_CLOSE_TIMEOUT_SECONDS", DEFAULTS.closeTimeoutSeconds, 1, 14),
  };
}

const CHROMIUM_ENGINES = new Set(["chrome", "chromium"]);

/**
 * The POST /v1/browsers body for one agent-browser launch request.
 * `on_expire: "delete"` is fixed: a browser whose agent-browser died is
 * deleted at `max_duration_minutes` instead of paused and kept.
 */
export function buildCreateOptions(settings, request) {
  const launch = (request && typeof request.launchOptions === "object" && request.launchOptions) || {};
  const engine = typeof launch.engine === "string" ? launch.engine.toLowerCase() : "chrome";
  if (!CHROMIUM_ENGINES.has(engine)) {
    throw new ConfigError(`Platinum browsers run Chromium; engine '${engine}' is not supported`);
  }
  const session = typeof request?.session === "string" && request.session ? request.session : "default";
  const name = (settings.browserName ?? `agent-browser ${session}`).slice(0, 64);
  const options = {
    name,
    max_duration_minutes: settings.maxDurationMinutes,
    on_expire: "delete",
    idle_timeout_minutes: settings.idleTimeoutMinutes,
    headful: settings.headful || launch.headed === true,
    metadata: {
      created_by: PACKAGE_NAME,
      agent_browser_session: session.slice(0, 512),
    },
  };
  if (settings.region) options.region = settings.region;
  if (settings.proxy) options.proxy = settings.proxy;
  if (settings.captcha) options.captcha = settings.captcha;
  if (settings.clickTurnstile) options.solve_captchas = true;
  if (settings.cdpAccess !== "full") options.cdp_access = settings.cdpAccess;
  if (settings.profileId) options.profile_id = settings.profileId;
  return options;
}

/** The create body with secrets removed, for logs and `platinum.check`. */
export function describeCreateOptions(options) {
  const copy = JSON.parse(JSON.stringify(options));
  if (copy.proxy && copy.proxy.password) copy.proxy.password = "[set]";
  if (copy.proxy && copy.proxy.username) copy.proxy.username = "[set]";
  return copy;
}
