# Mandate for Mac

A window onto the web app (app.oryxa.in), built with Electron. It holds no authority: the page is
the web app, signed in with the same session cookie, and the core decides everything. Every web
deploy reaches the app with no app update. The one credential it ever holds is a chat turn's
token, for minutes, while a chat runs on the person's own AI app (below).

What it adds over a browser tab: its own Dock icon and window, Mac menus, notifications from Mandate,
and the window's blur behind a see-through sidebar (the web app turns that on when it sees the
`MandateDesktop/` token in the user agent; see `web/src/lib/desktop-shell.ts`).

## Rules (src/rules.ts, tested)

- Mandate's pages stay in the window. From a Mandate page, only the start of a sign-in or Slack
  install (the core, WorkOS, Slack) loads in the window, since those come back with the session
  cookie; any other link, connecting an app included, opens in the default browser. Once a flow has left Mandate, its
  https pages load in the window until it returns; the title then names the site.
- `target=_blank` and `window.open`: Mandate's pages open in the window, other https sites and
  mail links in the default browser. Everything else (http, `file:`, `javascript:`, other apps'
  links) is refused.
- Only notifications, copying to the clipboard and full screen are allowed, and only to Mandate's
  own pages. No embedded views, no Node in the page, sandboxed renderer.
- The `localSources` bridge (`src/preload.cts`) shows itself only to Mandate's own page in the top
  frame, and main checks every call again (`bridgeAllowed`). It carries chat text and source
  records; never Node, file paths or tokens.

## Chats on the person's own AI app (ORY-303)

A chat can run on Claude Code installed and signed in on this Mac instead of Mandate's model
(`src/local/`). The core still decides every tool call, exactly as for Mandate's model.

- **Check** (`local/claude.ts check`): finds `claude` on PATH and in its installers' usual places,
  reads its version (2.0.43 or newer), and opens one idle Agent SDK session for sign-in and models.
  No prompt is sent. The last good model list is kept if a check can't read one.
- **Turn** (`local/turn.ts`): main asks the core for a turn with the page's session
  (`POST /v1/conversations/local`), gets the agent's instructions from the core's MCP prompt
  `agent`, and runs Claude Code in an empty temp folder with no settings, hooks, skills or
  built-in tools. Its one MCP server is a loopback proxy (`local/proxy.ts`) that adds the turn
  token to each request, so the token is renewed without reconnecting and never enters Claude's
  process. The reply streams to the page, and main reports how the turn ended to the core.
- **Fallback**: not installed, signed out, no first output within 8 s, a plan limit, or Claude
  stopping before it answered sends the turn to Mandate's model. The core shows one line saying
  why. A turn never falls back after a tool has run, so no action runs twice.
- Claude Code uses its own sign-in. The app never reads, copies or sends it.

A shipped app talks to api.oryxa.in. A local web app needs `MANDATE_API_URL` as well, or local AI
apps stay off.

## Develop

```sh
npm install
npm start                                        # opens app.oryxa.in
MANDATE_APP_URL=http://localhost:3000 npm start  # the local web app (web/: npm run dev)
MANDATE_APP_URL=http://localhost:3000 MANDATE_API_URL=http://localhost:8080 npm start  # with local AI apps
npm test
```

## Build

`npm run dist:mac` builds `release/Mandate-<version>-universal.dmg` on a Mac. CI does the same
(`.github/workflows/desktop.yml`) and keeps the .dmg on the run for 14 days.

The build is ad-hoc signed, not notarized: the first time, macOS refuses to open it; open it from
System Settings → Privacy & Security → Open Anyway. Signing, notarizing and auto-update need an
Apple Developer account.

Copied code and its licences: `THIRD_PARTY_NOTICES.md`.

## AI apps (src/runtime/, tested)

The Mac app can manage the AI coding apps on the person's Mac (Claude Code, Codex, OpenCode and
others from a catalog): install, sign in and out, on and off, models. It does this through T3 Code's
runtime (MIT, pinned to 0.1.14), run in the background as `serve` on 127.0.0.1 with telemetry off,
only once Mandate's page asks and stopped when the app quits. The first start downloads it from the
project's GitHub release into `~/Library/Application Support/Mandate/ai-apps/`, checked against the
SHA-256 hashes in `install.ts`; Apple silicon only, since there is no Intel build.

Mandate's own top frame gets `window.mandateAgents` (`types.ts`) from a session preload
(`runtime/preload.cts`); the main process checks the sender and every argument again (`ipc.ts`).
Chat turns never go through this runtime (a turn on Claude Code is `src/local/`'s, above). The
main process keeps the runtime's own session token, which reaches only the runtime and nothing in
Mandate. See `docs/security.md`, "AI apps runtime (T3 Code)".
