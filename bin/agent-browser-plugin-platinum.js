#!/usr/bin/env node
// Entry point agent-browser runs: one JSON request on stdin, one JSON answer
// on stdout, nothing else on stdout.

import { PROTOCOL, deleteBrowser, fail, handle } from "../src/plugin.js";

const shutdown = new AbortController();
let signals = 0;
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(name, () => {
    signals += 1;
    // First signal: stop the launch and delete what it created. Second: leave now.
    if (signals > 1) process.exit(130);
    shutdown.abort(new Error(`received ${name}`));
  });
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
    shutdown.signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

// agent-browser may be gone by the time the answer is written (EPIPE). Keep
// that from crashing the process, so the browser can still be deleted.
let stdoutError = null;
process.stdout.on("error", (error) => {
  stdoutError = stdoutError ?? error;
});

function write(response) {
  return new Promise((resolve) => {
    try {
      process.stdout.write(JSON.stringify(response), (error) => resolve(error ?? stdoutError));
    } catch (error) {
      resolve(error);
    }
  });
}

async function main() {
  const text = await readStdin().catch(() => "");
  if (text === null) {
    await write(fail("plugin received a stop signal"));
    return 0;
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    await write({ protocol: PROTOCOL, success: false, error: "request is not valid JSON" });
    return 0;
  }

  const result = await handle(input, { signal: shutdown.signal });
  let response = result.response;
  if (result.ownedBrowserId && shutdown.signal.aborted) {
    // A stop signal landed after the launch finished but before the answer
    // went out: nobody will ever close this browser, so delete it now.
    await deleteBrowser(result.client, result.ownedBrowserId).catch(() => {});
    response = fail("plugin received a stop signal");
  }
  const writeError = await write(response);
  if (writeError && result.ownedBrowserId && response.success) {
    // agent-browser is gone (EPIPE): the browser would run unclosed until its
    // max duration. Delete it instead.
    await deleteBrowser(result.client, result.ownedBrowserId).catch(() => {});
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(1),
);
