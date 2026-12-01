# claude-relay

Linear webhook → one of several `Mandate-Claude` Claude Code routines, one per Claude account
("workers"). When `claude-auto` is put on an issue in "Mandate — v1 launch", this Worker fires a
routine with the issue id (`ORY-123`) and nothing else. The routine claims the issue in Linear and
owns it to the end: fix, PR, watch CI, fix red, merge on green, or hand it to a person with a
comment. The prompt every worker runs is [ROUTINE.md](ROUTINE.md).

- Accepts only Linear's signature (`Linear-Signature`, HMAC-SHA256 of the body) on a delivery under
  60 s old; everything else is 401/204.
- Fires only when the label was just added (not on later edits), only for that project.
- **Which worker:** the issue number mod the worker count picks its home worker (ORY-157 of 4
  workers → slot 1, the second in `WORKERS`), so a re-label goes back to the same account. If that
  fire fails (run limit, outage, bad token) the next worker gets it. All failing → 502, Linear
  retries, and each worker's hourly run is the backstop.
- **Core lane:** an issue that also carries `claude-core` goes only to `CORE_WORKER`, which runs
  one core issue at a time, so migration numbers and `core/sql` never collide.
- Each worker's routine claims the issue with a Linear comment first, so two workers never work
  the same one. Scheduled runs only pick up issues in their own slot.
- Logs ids, worker name and status only.

## Set up a worker account (once per account)

For worker `<n>` (1–4):

1. **GitHub:** sign in to claude.ai with that account, connect GitHub
   (Settings → Connectors / claude.ai/code), and make sure the Claude GitHub App can reach
   `Shubham04-oss/mandate`.
2. **Linear:** connect the Linear connector, workspace Oryxa AI.
3. **Environment:** create a cloud environment for the repo (network access to GitHub, npm,
   crates.io; the same setup as the existing worker).
4. **Routine:** create a routine named `Mandate-Claude <n>`:
   - prompt: [ROUTINE.md](ROUTINE.md) below the line, with `<N>`, `<COUNT>` and `<SLOT>` filled in;
   - repository `Shubham04-oss/mandate`, the environment above, Linear and GitHub connectors;
   - schedule: hourly, offset per worker (1 at :00, 2 at :15, 3 at :30, 4 at :45);
   - add an **API trigger** and copy its token.
5. **Relay secrets** (from your Mac, paste, never into chat):

   ```sh
   cd tools/claude-relay
   echo -n trig_XXXX | npx wrangler secret put W<n>_ID
   pbpaste | npx wrangler secret put W<n>_TOKEN; pbcopy </dev/null
   ```

The existing routine is worker 1. It keeps its `ROUTINE_ID`/`ROUTINE_TOKEN` secrets (no `W1_*` needed), but re-paste its prompt from [ROUTINE.md](ROUTINE.md) with worker `1`, slot `0`, so it claims issues and stops taking other workers' slots.

## Switch on

When every worker in the list has both secrets, uncomment `"WORKERS": "1,2,3,4"` in
`wrangler.jsonc` and `npx wrangler deploy`. Until then the Worker keeps firing the single routine in
`ROUTINE_ID`/`ROUTINE_TOKEN`. To take a worker out, drop it from `WORKERS`, redeploy, and update
`<COUNT>`/`<SLOT>` in every routine so the scheduled runs still cover every slot.

Create the `claude-core` label in Linear (team Oryxa) for core issues.

## First set up (Worker and webhook)

```sh
cd tools/claude-relay && npm install
npx wrangler deploy                                         # prints https://claude-relay.<sub>.workers.dev
pbpaste | npx wrangler secret put LINEAR_WEBHOOK_SECRET; pbcopy </dev/null
```

In Linear: Settings → API → Webhooks → New webhook, URL = the Worker URL, team Oryxa, events:
Issues. Its signing secret is `LINEAR_WEBHOOK_SECRET`.

Test: `npm test`. Check it live: add `claude-auto` to an issue; `npx wrangler tail` shows
`{"fired":"ORY-N","worker":"2","status":200}` and a run appears in that account's routine history.
