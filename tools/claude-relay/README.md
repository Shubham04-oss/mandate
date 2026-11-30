# claude-relay

Linear webhook → the `mandate-claude-auto` Claude Code routine. When `claude-auto` is put on an
issue in "Mandate — v1 launch", this Worker fires the routine with the issue id (`ORY-123`) and
nothing else. The routine re-checks the issue in Linear and does the work (fix, PR, merge on green,
held for review if it touches the security core). Its hourly schedule picks up anything missed.

- Accepts only Linear's signature (`Linear-Signature`, HMAC-SHA256 of the body) on a delivery under
  60 s old; everything else is 401/204.
- Fires only when the label was just added (not on later edits), only for that project.
- Logs ids and status only.

## Set up (once)

```sh
cd tools/claude-relay && npm install
npx wrangler deploy                                         # prints https://claude-relay.<sub>.workers.dev
pbpaste | npx wrangler secret put ROUTINE_TOKEN; pbcopy </dev/null  # the routine's API token, from the clipboard
echo -n trig_XXXX | npx wrangler secret put ROUTINE_ID      # the routine id
```

In Linear: Settings → API → Webhooks → New webhook, URL = the Worker URL, team Oryxa, events:
Issues. Copy its signing secret, then:

```sh
pbpaste | npx wrangler secret put LINEAR_WEBHOOK_SECRET; pbcopy </dev/null
```

Test: `npm test`. Check it live: add `claude-auto` to an issue; `npx wrangler tail` shows
`{"fired":"ORY-N","status":200}` and a run appears in the routine's history.
