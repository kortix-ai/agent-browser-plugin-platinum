# agent-browser-plugin-platinum

A [`browser.provider`](https://agent-browser.dev/plugins) plugin that runs [agent-browser](https://github.com/vercel-labs/agent-browser) in a [Platinum](https://platinum.dev) cloud browser: Chromium in its own microVM, driven over CDP.

```bash
export PLATINUM_API_KEY=pt_live_...
agent-browser --provider platinum open https://example.com
agent-browser snapshot -i
agent-browser click @e1
agent-browser screenshot page.png
agent-browser close        # deletes the Platinum browser
```

Each agent-browser session gets its own Platinum browser. `close` deletes it. A browser whose agent-browser died is deleted by Platinum at its maximum duration (60 minutes by default).

## Install

```bash
npm install -g agent-browser
agent-browser plugin add kortix-ai/agent-browser-plugin-platinum
```

`plugin add` asks the plugin for its manifest and writes this entry to `~/.agent-browser/config.json`:

```json
{
  "name": "platinum",
  "command": "npx",
  "args": ["-y", "github:kortix-ai/agent-browser-plugin-platinum"],
  "capabilities": ["browser.provider", "platinum.check"]
}
```

agent-browser then runs `npx` for every launch and close, and `npx` checks GitHub each time: about 1.5 seconds per call in our runs. To skip that, install the plugin once and point the entry at its command:

```bash
npm install -g github:kortix-ai/agent-browser-plugin-platinum
```

```json
{
  "name": "platinum",
  "command": "agent-browser-plugin-platinum",
  "capabilities": ["browser.provider", "platinum.check"]
}
```

You do not need `agent-browser install`: the browser runs on Platinum, not on your machine.

Requirements: Node.js 18 or newer, agent-browser with `browser.provider` plugins (tested with 0.45.1), and a Platinum API key. A key with the `browsers:write` scope covers every call the plugin makes. Create one in the Platinum dashboard under **API Keys**.

## Use

Set the key in the environment, then pass `--provider platinum` (or set `AGENT_BROWSER_PROVIDER=platinum`) on the first command of a session:

```bash
export PLATINUM_API_KEY=pt_live_...
agent-browser --provider platinum open https://example.com
```

agent-browser runs the plugin from its background daemon, and the daemon keeps the environment of the command that started it. Set `PLATINUM_*` variables before the first command of a session. To change them, `agent-browser close` and start again.

Check the key and the options without creating a browser:

```bash
agent-browser plugin run platinum platinum.check
```

It answers with your organization's running and maximum browsers, and the create body the plugin would send (proxy credentials hidden). agent-browser hides a provider plugin's error text during `open`, so run this when a launch fails.

## Options

All options are environment variables. Nothing that costs extra is on by default.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLATINUM_API_KEY` | required | Platinum API key. Read from the environment only, never logged, never put in a command line. |
| `PLATINUM_BASE_URL` | `https://api.platinum.dev` | API address. Must be `https`. |
| `PLATINUM_MAX_DURATION_MINUTES` | `60` | Platinum deletes the browser after it has run this long (1 to 10080). This is the backstop when agent-browser dies without `close`. |
| `PLATINUM_IDLE_TIMEOUT_MINUTES` | `0` | Pause the browser after this many idle minutes. `0` never pauses. See [Lifecycle](#lifecycle) before you set it. |
| `PLATINUM_REGION` | Platinum's choice | Region to run in, such as `eu-west` or `us-east`. |
| `PLATINUM_HEADFUL` | `false` | Run a real Chromium window on a virtual 1920x1080 display. `agent-browser --headed` does the same. |
| `PLATINUM_PROXY` | none | `managed` for Platinum's residential proxy (billed per GiB), or your own `http://`, `https://` or `socks5://user:pass@host:port`. |
| `PLATINUM_PROXY_COUNTRY` | none | Two-letter exit country for the managed proxy, such as `US`. With your own proxy, it sets only the browser's languages and timezone. |
| `PLATINUM_CAPTCHA` | `off` | `auto` solves the CAPTCHAs the browser meets, `manual` only on request. Billed per successful solve. Granted per organization. |
| `PLATINUM_CAPTCHA_MAX_SOLVES` | `20` | With `PLATINUM_CAPTCHA`: at most this many solves per browser. |
| `PLATINUM_CAPTCHA_MAX_SPEND_USD` | `0.05` | With `PLATINUM_CAPTCHA`: at most this much spent on solves per browser. |
| `PLATINUM_CLICK_TURNSTILE` | `false` | The browser clicks Cloudflare Turnstile checkboxes itself, at no charge. |
| `PLATINUM_CDP_ACCESS` | `full` | `restricted` keeps cookies and stored data out of reach of CDP clients. `cookies get`, `state save`, `upload` and `trace start` are then refused. |
| `PLATINUM_PROFILE_ID` | none | Start from a saved Platinum profile (`bpf_...`), already signed in. |
| `PLATINUM_LIVE_VIEW` | `off` | `view` or `control` mints a live link to the browser's screen. It is in `providerMetadata.liveViewUrl` of `agent-browser --provider platinum --json open`. Anyone with the link can watch (`view`) or also click and type (`control`). |
| `PLATINUM_BROWSER_NAME` | `agent-browser <session>` | Name shown in the Platinum dashboard. |
| `PLATINUM_LAUNCH_TIMEOUT_SECONDS` | `50` | Give up on a launch after this long (1 to 55), before agent-browser's own 60-second plugin timeout. |
| `PLATINUM_CLOSE_TIMEOUT_SECONDS` | `10` | Time allowed for the delete on `close` (1 to 14), inside agent-browser's 15-second limit. |
| `PLATINUM_PLUGIN_LOG` | none | Append a JSON line per lifecycle event to this file. It never holds the key, a CDP URL or a live link. |

Every browser is tagged with `created_by=agent-browser-plugin-platinum` and `agent_browser_session=<session>`, so you can find yours in the dashboard or with `GET /v1/browsers?metadata[created_by]=agent-browser-plugin-platinum`.

## Lifecycle

| Event | What the plugin does |
| --- | --- |
| `browser.launch` | `POST /v1/browsers` with `max_duration_minutes` and `on_expire: "delete"`, then returns the browser's CDP URL to agent-browser with `cleanup: { browserId }`. |
| `browser.close` (`agent-browser close`, or a failed connect) | `DELETE /v1/browsers/{id}`. A browser that is already gone counts as closed. |
| Launch deadline passed, or SIGINT, SIGTERM or SIGHUP during a launch | Aborts the create, or deletes the browser if the create already returned, and answers a failure. |
| agent-browser gone before the answer is written | Deletes the browser it just created. |
| agent-browser killed, or the machine lost, after the launch | Nothing runs. Platinum deletes the browser at `max_duration_minutes`. |

The create carries no `Idempotency-Key`, on purpose: if the plugin dies mid-create, the API stops the create and deletes the browser itself.

The idle timeout defaults to `0` because a paused browser has no expiry. An idle pause would stop the maximum-duration clock, and a browser whose agent-browser died would stay paused, billed for its disk, until you delete it.

## Measured

agent-browser 0.45.1 on Linux, against Platinum's development deployment (region `eu-west`), 2026-12-24. Each run: `open https://example.com`, `get title`, `snapshot -i`, `click @e1`, `get url`, `screenshot`, `close`. All passed.

| Step | `plugin add` (npx), 4 runs | Global install, 4 runs |
| --- | --- | --- |
| First `open`, from command to loaded page: daemon start, plugin, create, CDP connect, navigation | 3.53 to 3.86 s, median 3.73 s | 1.85 to 5.08 s, median 1.92 s |
| Platinum create inside that | 0.76 to 0.85 s | 0.68 to 4.04 s, median 0.79 s |
| `close`, until the browser is deleted | 1.78 to 1.96 s | 0.26 to 0.31 s |
| `DELETE` inside that | 86 to 128 ms | 86 to 131 ms |

The other commands do not involve the plugin: `snapshot -i` took 0.17 to 0.26 s, `click @e1` with its navigation 0.71 to 0.93 s, and `screenshot` 0.13 to 0.25 s.

After every `close`, `GET /v1/browsers/{id}` answered `deleted`.

A crash: with `PLATINUM_MAX_DURATION_MINUTES=1`, we killed the agent-browser daemon with SIGKILL right after `open`. Platinum deleted the orphaned browser 25 seconds after its `expires_at`, 85 seconds after it started.

## Limits

- Chromium only. `--engine firefox` and other engines are refused.
- `--user-agent` and `--color-scheme` are not sent to Platinum. The browser presents Platinum's consistent desktop fingerprint.
- One Platinum browser per agent-browser session. It counts against your organization's browser and sandbox limits, and is billed while it runs.
- A CDP URL lasts one hour. A connection that is already open keeps working after that. A session that runs longer than an hour and reconnects needs a new launch.
- agent-browser refuses `download` for a browser it did not launch, and `upload` needs the file on the browser's machine. See Platinum's [agent-browser page](https://www.platinum.dev/docs/browsers-agent-browser).
- agent-browser does not show a provider plugin's error text. Use `agent-browser plugin run platinum platinum.check` or `PLATINUM_PLUGIN_LOG` to see why a launch failed.
- A launch has 60 seconds in agent-browser. A cold browser image or a busy organization can take longer, and the launch then fails with no browser left behind.

## Privacy

The plugin talks only to the Platinum API at `PLATINUM_BASE_URL`. It sends your API key (as the `Authorization` header), the create options above with the browser name and the two tags, and the browser id on close. The pages you open, and everything agent-browser does in them, go to the Platinum browser over CDP, not through the plugin. The plugin sends no telemetry.

## Development

```bash
npm install
npm test
```

The tests start a fake Platinum API on a loopback port and run the plugin exactly as agent-browser does: one JSON request on stdin, one answer on stdout.

## License

MIT

## See also

- [Headless browser test](https://headless-check.pages.dev/): what a site can see about the browser agent-browser drives
