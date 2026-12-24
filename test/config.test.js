import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConfigError,
  buildCreateOptions,
  describeCreateOptions,
  resolveBaseUrl,
  resolveSettings,
} from "../src/config.js";

const request = (launchOptions = {}, session = "s1") => ({
  provider: "platinum",
  session,
  launchOptions: { headed: false, engine: "chrome", ...launchOptions },
});

const build = (env, req = request()) => buildCreateOptions(resolveSettings(env), req);

test("defaults: one hour cap that deletes, no idle pause, no proxy, no captcha, tagged", () => {
  assert.deepEqual(build({}), {
    name: "agent-browser s1",
    max_duration_minutes: 60,
    on_expire: "delete",
    idle_timeout_minutes: 0,
    headful: false,
    metadata: { created_by: "agent-browser-plugin-platinum", agent_browser_session: "s1" },
  });
});

test("default API address is the hosted one", () => {
  assert.equal(resolveSettings({}).baseUrl, "https://api.platinum.dev");
});

test("agent-browser --headed and PLATINUM_HEADFUL both ask for a headful browser", () => {
  assert.equal(build({}, request({ headed: true })).headful, true);
  assert.equal(build({ PLATINUM_HEADFUL: "1" }).headful, true);
  assert.equal(build({ PLATINUM_HEADFUL: "false" }).headful, false);
});

test("managed residential proxy, with the exit country upper-cased", () => {
  assert.deepEqual(build({ PLATINUM_PROXY: "managed", PLATINUM_PROXY_COUNTRY: "us" }).proxy, {
    type: "managed",
    country: "US",
  });
  assert.deepEqual(build({ PLATINUM_PROXY: "residential" }).proxy, { type: "managed" });
});

test("no proxy for none/off and when unset", () => {
  assert.equal(build({ PLATINUM_PROXY: "none" }).proxy, undefined);
  assert.equal(build({ PLATINUM_PROXY: "off" }).proxy, undefined);
  assert.equal(build({}).proxy, undefined);
});

test("own proxy URL is split into server and credentials, which describe hides", () => {
  const options = build({ PLATINUM_PROXY: "http://me:p%40ss@proxy.example.com:8080", PLATINUM_PROXY_COUNTRY: "de" });
  assert.deepEqual(options.proxy, {
    server: "http://proxy.example.com:8080",
    username: "me",
    password: "p@ss",
    country: "DE",
  });
  const described = describeCreateOptions(options);
  assert.equal(described.proxy.password, "[set]");
  assert.equal(described.proxy.username, "[set]");
  assert.equal(options.proxy.password, "p@ss", "describe must not change the original");
});

test("bad proxy settings are refused", () => {
  assert.throws(() => build({ PLATINUM_PROXY: "ftp://proxy.example.com:21" }), ConfigError);
  assert.throws(() => build({ PLATINUM_PROXY: "http://proxy.example.com" }), /host and port/);
  assert.throws(() => build({ PLATINUM_PROXY: "maybe" }), ConfigError);
  assert.throws(() => build({ PLATINUM_PROXY_COUNTRY: "US" }), /needs PLATINUM_PROXY/);
  assert.throws(() => build({ PLATINUM_PROXY: "managed", PLATINUM_PROXY_COUNTRY: "USA" }), /two-letter/);
});

test("CAPTCHA solving is off unless asked, and capped when on", () => {
  assert.equal(build({}).captcha, undefined);
  assert.equal(build({ PLATINUM_CAPTCHA: "off" }).captcha, undefined);
  assert.deepEqual(build({ PLATINUM_CAPTCHA: "auto" }).captcha, { solve: "auto", max_solves: 20, max_spend_usd: 0.05 });
  assert.deepEqual(
    build({ PLATINUM_CAPTCHA: "manual", PLATINUM_CAPTCHA_MAX_SOLVES: "5", PLATINUM_CAPTCHA_MAX_SPEND_USD: "0.5" }).captcha,
    { solve: "manual", max_solves: 5, max_spend_usd: 0.5 },
  );
  assert.throws(() => build({ PLATINUM_CAPTCHA: "always" }), /PLATINUM_CAPTCHA must be one of/);
  assert.throws(() => build({ PLATINUM_CAPTCHA: "auto", PLATINUM_CAPTCHA_MAX_SOLVES: "0" }), ConfigError);
});

test("Turnstile click, restricted CDP, region and saved profile pass through", () => {
  const options = build({
    PLATINUM_CLICK_TURNSTILE: "true",
    PLATINUM_CDP_ACCESS: "restricted",
    PLATINUM_REGION: "us-east",
    PLATINUM_PROFILE_ID: "bpf_01ABCDEF",
  });
  assert.equal(options.solve_captchas, true);
  assert.equal(options.cdp_access, "restricted");
  assert.equal(options.region, "us-east");
  assert.equal(options.profile_id, "bpf_01ABCDEF");
  assert.equal(build({ PLATINUM_CDP_ACCESS: "full" }).cdp_access, undefined);
});

test("numeric limits are range-checked", () => {
  assert.equal(build({ PLATINUM_MAX_DURATION_MINUTES: "10080" }).max_duration_minutes, 10080);
  assert.equal(build({ PLATINUM_IDLE_TIMEOUT_MINUTES: "15" }).idle_timeout_minutes, 15);
  assert.throws(() => build({ PLATINUM_MAX_DURATION_MINUTES: "0" }), /between 1 and 10080/);
  assert.throws(() => build({ PLATINUM_MAX_DURATION_MINUTES: "10081" }), /between 1 and 10080/);
  assert.throws(() => build({ PLATINUM_MAX_DURATION_MINUTES: "1.5" }), /whole number/);
  assert.throws(() => build({ PLATINUM_IDLE_TIMEOUT_MINUTES: "-1" }), /whole number/);
  assert.throws(() => resolveSettings({ PLATINUM_LAUNCH_TIMEOUT_SECONDS: "56" }), /between 1 and 55/);
  assert.throws(() => resolveSettings({ PLATINUM_CLOSE_TIMEOUT_SECONDS: "15" }), /between 1 and 14/);
});

test("the API address must be https, except loopback, and carry no credentials", () => {
  assert.equal(resolveBaseUrl({ PLATINUM_BASE_URL: "https://api.example.test/" }), "https://api.example.test");
  assert.equal(resolveBaseUrl({ PLATINUM_BASE_URL: "http://127.0.0.1:8787" }), "http://127.0.0.1:8787");
  assert.throws(() => resolveBaseUrl({ PLATINUM_BASE_URL: "http://api.example.test" }), /https/);
  assert.throws(() => resolveBaseUrl({ PLATINUM_BASE_URL: "https://u:p@api.example.test" }), /credentials/);
  assert.throws(() => resolveBaseUrl({ PLATINUM_BASE_URL: "not a url" }), /valid URL/);
});

test("only Chromium engines are accepted", () => {
  assert.equal(build({}, request({ engine: "chromium" })).headful, false);
  assert.throws(() => build({}, request({ engine: "firefox" })), /engine 'firefox' is not supported/);
  assert.throws(() => build({}, request({ engine: "lightpanda" })), ConfigError);
});

test("bad region, profile id, live view and CDP access values are refused", () => {
  assert.throws(() => build({ PLATINUM_REGION: "US East" }), /PLATINUM_REGION/);
  assert.throws(() => build({ PLATINUM_PROFILE_ID: "profile-1" }), /bpf_/);
  assert.throws(() => resolveSettings({ PLATINUM_LIVE_VIEW: "drive" }), /PLATINUM_LIVE_VIEW/);
  assert.throws(() => resolveSettings({ PLATINUM_CDP_ACCESS: "none" }), /PLATINUM_CDP_ACCESS/);
  assert.throws(() => resolveSettings({ PLATINUM_HEADFUL: "maybe" }), /true or false/);
});

test("the browser name follows the session and fits 64 characters", () => {
  assert.equal(build({}, request({}, "x".repeat(100))).name.length, 64);
  assert.equal(build({ PLATINUM_BROWSER_NAME: "checkout bot" }).name, "checkout bot");
  assert.equal(build({}, { launchOptions: {} }).name, "agent-browser default");
});
