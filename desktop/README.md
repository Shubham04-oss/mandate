# Mandate for Mac

A window onto the web app (app.oryxa.in), built with Electron. It holds no authority and no
credentials of its own: the page is the web app, signed in with the same session cookie, and the
core decides everything. Every web deploy reaches the app with no app update.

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

## Develop

```sh
npm install
npm start                                        # opens app.oryxa.in
MANDATE_APP_URL=http://localhost:3000 npm start  # the local web app (web/: npm run dev)
npm test
```

## Build

`npm run dist:mac` builds `release/Mandate-<version>-universal.dmg` on a Mac. CI does the same
(`.github/workflows/desktop.yml`) and keeps the .dmg on the run for 14 days.

The build is ad-hoc signed, not notarized: the first time, macOS refuses to open it; open it from
System Settings → Privacy & Security → Open Anyway. Signing, notarizing and auto-update need an
Apple Developer account.
