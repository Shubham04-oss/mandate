# Security model

## Trust boundaries

| Zone | Trusted with | Never trusted with |
| --- | --- | --- |
| Rust core | Policy decisions, grants, credential requests, audit | Input from anyone, including eve |
| eve (agent brain) | Running a conversation | Credentials, access decisions, tenant selection |
| Models | Text in, text out | Anything they say about permissions |
| Browser sessions | Acting on a page for one task | Long-lived credentials |
| Web app | Showing what the core returns | Any decision |
| Mac app | Driving the member's own AI app for one turn, with a local turn token (ORY-304) | Any decision, the AI app's login, other people's data |

## Rules

1. **Fail closed.** If policy, the token vault, signing or decoding errors, the answer is no.
2. **One gate.** Every tool call goes through the core's MCP server and its policy check, even when
   eve already asked. eve's approval hook only makes cards appear early.
3. **No credential leaves the vault for longer than one call.** The core asks AgentCore Identity for
   a short-lived token per call; it is never logged, stored or returned to eve.
4. **Tenant on everything.** Every request carries a tenant from verified auth; every table has a
   tenant id with row-level security; the core refuses any cross-tenant reference.
5. **Typed input.** Ids from users, chat platforms, eve, models and webhooks are parsed into
   validated types before they reach SQL, policy, logs or tools.
6. **Grants expire.** Time-boxed access is a grant with an expiry evaluated at decision time.
7. **Everything decided is audited.** Allowed, asked, refused, approved by whom, with the grant used.
8. **Guard what leaves.** Answers and agent-to-agent messages pass the output guard before they are
   posted or sent. Where the guardrail only masked personal data, only its masked copy leaves.
9. **Policy changes are proven.** Cedar SymCC checks every change to policies in CI; a change that
   widens access needs explicit approval from the policy's owner.
10. **Outbound HTTP** from the core only to allowlisted hosts, with resolved addresses checked
    against private and metadata ranges.
11. **Dependencies** carry permissive licences and pass `cargo deny`; secrets never appear in code,
    tests, logs, commits or PR text.

## Sign-in rate limits

- Code and password checks share one 5-per-minute bucket per email, so anyone can use up a
  victim's minute, which also blocks their verify-email and invite-accept. That is an accepted
  trade-off: it bounds the guessing rate whatever token, step or IP the guesser uses, but not the
  total (about 7,200 a day), so the caps below bound that.
- Two-step (TOTP) codes: 5 a minute per factor, and 10 wrong codes per factor per UTC day
  (ORY-292). Each guess takes a slot before WorkOS sees it, so parallel guesses can't pass the cap;
  a code WorkOS takes, or can't check, gives it back. Past the cap the factor is locked until the
  next UTC day (`daily_limit`), so someone holding the password gets about 10 guesses a day, and
  anyone with the password can lock its owner out of two-step for the day (accepted). A sign-in
  step is dropped after 3 wrong codes, so more guesses need the password again.
- Auth emails (sign-in code, verification, reset, invitation) are budgeted where they are sent
  (`core/src/email/auth.rs`): 10 an hour per address, however it is typed, and 1,000 an hour for
  everyone, counted when an email is sent (a throttled retry costs nothing). No daily cap per
  address: anyone who knows an address could spend it to stop that person's sign-in codes until
  midnight. An email over a budget is skipped and not retried; the first past
  the hourly ceiling logs an error, which reaches error tracking. So the sign-in form can't
  flood one inbox, and a spray at made-up addresses can't bounce SES into pausing every tenant's
  email, at the cost that such a spray stops everyone's auth emails for the rest of the hour.
- The per-IP limit keys on `CF-Connecting-IP` (`MANDATE_TRUST_CF_IP=1`), set by Cloudflare and
  passed in by the tunnel's sidecar on localhost. The core honours it only from a loopback peer:
  eve also reaches the core's port (for `/mcp`), but from its own address, so a header it sends is
  ignored and eve is limited by that address.
- **Sign-up reaches WorkOS only after its emailed code (ORY-291).** Until then it is a `sign_ups`
  row (email, name, org name; never the password), so an unverified sign-up claims no email, sets
  no password or name, and locks no one out. Every sign-up does the same work and gets the same
  answer whether or not the email has an account: the auth email loop sends a code either way, and
  WorkOS is not called. The verify step sends the password again; only then is the WorkOS user made
  (email verified), so only whoever holds the code learns that the email already has an account
  (409: sign in, or reset the password).
- Sign-up codes are Mandate's own: 6 digits, a new one per send (at most 5 per sign-up), stored
  only as a SHA-256 bound to the sign-up, single use, 10 minutes, 3 wrong codes, and the per-email
  limit above. Like phone codes, a stored hash of 6 digits is reversible by anyone who can read the
  table; it lives 10 minutes.
- Rows the old sign-up left (`sign_up_passwords`) still guard the WorkOS users it made until each
  is confirmed or reset, and the name that sign-up chose is cleared when its password is
  neutralised. A row with no user (WorkOS never answered) no longer blocks anyone.

## Session membership

- A session re-checks the member's WorkOS membership and role at most every 5 minutes; a membership
  that is gone or inactive ends the session. Admin rights can lag a WorkOS change by that window.
- If WorkOS can't be reached, the stored membership is used for up to 1 hour after the last good
  check, then requests answer 503 until WorkOS answers again. So stale admin rights last at most 1 hour.
- One request makes each window's check. Past that hour, requests that arrive while it runs wait
  up to 5 seconds for its answer (the role it found, or signed out) instead of answering 503 (ORY-160).
- A session belongs to the WorkOS user who signed in. When the directory changes a member's email
  and so moves them to another WorkOS user (or to none), the old user's sessions and linked channel
  accounts end in the sync's transaction; the member and everything else they hold stay. The
  re-check also ends any session whose user is no longer the member's, which catches a sign-in
  racing the sync (ORY-293).
- The org picker comes before sign-in finishes, so it shows no tenant data: its orgs carry `summary: null`.
  After sign-in, `/v1/me` counts people and agents only in the session's own tenant; the other orgs
  carry `summary: null`, since reading them would cross tenants.
- In Mandate, roles change through `PATCH /v1/org/members/{id}/role`, decided on WorkOS's current
  roles (the caller's and the target's), not the stored ones: an owner sets any role, an admin moves
  people between member and admin only, a member can't. Through Mandate the last WorkOS owner can't
  stop being owner (role changes are serialized per org to keep that true); WorkOS's dashboard can
  still do it. WorkOS changes first and is the source of truth; a member who never signed in has no
  WorkOS user, so their role can't be changed until they do.
- Invites (`/v1/org/invites`) follow the same rules, on WorkOS's current role: an owner invites
  with any role, an admin as member or admin only, a member can't; listing (it shows invitees'
  emails), resending and revoking are for owners and admins, and only an owner resends or revokes
  an owner invite. Another organization's invitation reads as not found. Each person makes at most
  30 send or resend attempts per clock hour, an organization at most 50 in all, and one
  invitation is resent at most 3 times an hour. The invite token and accept link never leave WorkOS
  and the invitation email path: no response, event, log or span carries them. WorkOS's own
  invitation email must stay switched off in its dashboard (it is, since 2026-11-29); the invitation
  email comes from Mandate's email path (ORY-60), so no one gets two.
- Accepting an invitation with a name and password says why it failed, to the invitation token's
  holder only: WorkOS refused the password (400 with the rules), or the invited email already has
  an account and this isn't its password (409; enter it, or reset it). The earlier "do not match"
  already told the same, and the token reached that inbox (ORY-285).

## Teams (ORY-93 step 4)

- **Who manages a team** is read from the database in the request's transaction, never from the
  session: org owners and admins manage every team, and only they create or delete one; a team
  admin (a Mandate role on `team_members`) renames their own team, adds and removes its members,
  and sets its admins, approvers and approvals rule. Whoever creates a team joins it as a team
  admin in the same transaction (ORY-198), so they keep managing it if they stop being an org
  admin, until they are removed from it like any other member. Members get 403. An org admin
  demoted in WorkOS keeps these rights until the session re-check follows the role (at most 5
  minutes, or 1 hour while WorkOS is down), as for every admin route.
- **Directory teams** keep their name and members in the directory: changing either here answers
  409. Their admins, approvers and approvals rule are Mandate's. The directory sync never takes
  over or deletes a team made in Mandate, even if a group's id maps to the same team id.
- **Who approves for a team bot:** any team member but the requester, until the team chooses
  approvers; from then on only approvers, and still never the requester. Choosing an approver
  switches the team to approvers-only, and only an explicit change switches it back, so the last
  approver leaving the team or the org leaves nobody able to decide (fail closed) rather than
  everybody. The rule is checked when an approval is decided and again when it is spent, so an
  approver who loses the flag in between cannot spend it. Emails and cards go to exactly that set,
  and the same set decides the bot's schedules (`schedules::decides`): a non-approver member cannot
  read, resume or remove another member's schedule.
- **Another org's** team or member reads as not found. Adding a member checks they are still in the
  org, and a foreign key closes the race with a removal under way: the add waits for it, then fails.
  A changed team's row is locked for the transaction, so changes to one team never interleave.
- Each person makes at most 60 team changes a minute. Team events carry ids only.

## Agent names (ORY-176)

- **Who renames** (`PATCH /v1/agents/{id}`) is read from the database in the request's
  transaction: a personal agent's owner renames it, and org owners and admins rename any agent,
  team bots included. Anyone else gets 403; another org's agent reads as not found.
- **Names are display only**, never used for access: 1 to 40 characters, whitespace collapsed, no
  control or invisible format characters (bidi controls, zero-width), so a name can't render as
  another's. An agent nobody named shows as "Atlas", never its id.
- Each rename writes an audit row (the name by hash only) and publishes `agent.renamed.v1` (ids
  only) in its transaction; each person makes at most 20 renames a minute.
- **The character an agent is drawn as** (ORY-234) is picked through the same `PATCH`, by the same
  people, and is display only: one of the 30 fixed ids in `assets/agent-avatars`, anything else is
  `invalid_input`. Each pick writes an audit row (`agent.avatar`, value by hash) and publishes
  `agent.updated.v1` with `change: avatar`, sharing the rename rate limit.
- A person's name follows WorkOS at each sign-in, so the web shows it rather than their email; a
  name the directory gave them stays the directory's.

## Team bots (ORY-193)

- **Who manages a team's bots** (`/v1/org/teams/{id}/agents`) is read from the database in the
  request's transaction: org owners and admins and that team's admins create, rename, describe,
  pause, resume and remove them; the team's members and org admins read them. Anyone else gets 403;
  another org's team or bot, a personal agent or another team's bot reads as not found.
- **A new bot has no grants**; admins grant it through `/v1/grants`. The app role inserts only team
  bots: its insert grant on `agents` leaves out `owner_member`.
- **Paused or removed, a bot starts nothing.** The channel gateway forwards nothing to a disabled
  agent, the registry starts no turn for one (a queued forward token included), its schedules skip,
  and the gate refuses its calls. Resuming undoes only a pause: a bot an org admin turned off stays
  off (409), and a deleted team's bots are off for good, a paused one included.
- **Removal keeps the bot,** disabled, so its audit and conversations still resolve; its grants and
  unspent approvals go in the same transaction, as a team delete's do.
- Names follow the rules above; a description is display only, at most 280 characters, with no
  control or invisible characters. Each change writes an audit row (text by hash only) and publishes
  `agent.created.v1`, `agent.updated.v1` or `agent.disabled.v1` (ids and enums) in its transaction,
  within teams' limit of 60 changes a minute per person.
- **Team admins manage their bots' tools (ORY-201, ORY-200; decided by Shubham 2026-12-03).** A
  team grant reaches the team's bots at the gate, so `/v1/grants` lets a team admin (not an org
  admin) manage grants to the teams they admin and to those teams' bots. Listing gives them those
  live grants, paused bots' included, in the same shape org admins get. They create grants for
  those principals under the same rules (90 days at most, standing allowed, never to a paused bot;
  External and Delete still always ask), recorded as theirs. A member, a personal agent (their
  own included) or another team is 403. Their team-admin row is locked until the grant commits,
  so a team delete, demotion or removal under way waits, then takes the grant with it. They
  revoke any grant to those principals, a paused bot's or an org admin's included, since revoking
  only narrows; any other grant reads as not found. **No Composio tool:** a team bot
  reaches only an org-mode app's shared account, which is the org's to grant, and an app moved to
  org mode keeps its grants, so a team admin's Composio grant is 403 whatever the mode. Who
  admins which team is read in the request's transaction, so a demoted or removed team admin, like
  anyone who admins no team, gets 403.

## Team memory (ORY-211)

- **Kept apart from members' memory.** A team's entries live in their own namespace
  (`/mandate/t/<tenant>/tm/<team>/`) with the tag `tm:<team>`, built from validated ids only. A
  team bot's recall in a web chat or a DM reads its team's entries and instructions, never the
  speaker's own memory, and only when the speaker may use the bot; a personal agent never reads a
  team's. A team bot never writes or forgets member memory, and its conversations are never
  learned from (ORY-230).
- **Not in shared channels.** In a shared space a team bot gets the space's memory, as any agent
  does, and neither its team's entries nor its instructions, since people off the team may read
  the channel (decision 2).
- **Who** is read from the database in the request's transaction: the team's members and org
  admins read the entries and instructions; the team's admins and org admins add, forget and set
  them. Anyone else gets 403; another org's team, or an entry that is not this team's live one,
  reads as not found.
- **Written by people, screened.** Entries are added on the team's page, typed or copied ("save
  to team") from one of the caller's own live member records, which stays where it was. Both pass
  the injection screen and the output guard, fail closed, like every memory write. Instructions
  are the admins' own words for their bots, like a bot's description: at most 4,000 characters,
  no control or invisible characters but line breaks and tabs, not screened.
- **Audited, ids on the bus.** Each add, copy, forget and instructions change writes an audit row
  in its transaction (text by hash only) and publishes `memory.team_added.v1`,
  `memory.removed.v1` or `team.updated.v1`, ids only. Deleting a team forgets its entries in the
  same transaction, so a team made later with the same id never sees them.

## Standing-grant suggestions (ORY-210)

- **Suggesting grants nothing.** "Always allow" on an approval
  (`POST /v1/approvals/{id}/suggest-standing`) records a suggestion only; no grant exists until an
  org admin confirms it. Only someone who may decide that approval (the `decider!` rule, read in the
  request's transaction) can suggest: anyone else gets what deciding would give them (404 if the
  approval is hidden from them, 403 if it is not theirs to decide, 409 for a disabled agent).
- **As narrow as the asks it replaces.** The suggested grant is for the approval's agent itself
  (never its owner or team) and its tool, standing, for 90 days (`MAX_GRANT`) from the confirm.
  The evidence (approved N of M asks by that agent for that tool in the last 14 days) is counted by
  the core when suggested. At most one suggestion per principal and tool is open; a repeat returns it.
- **Only org owners and admins settle one** (`/v1/standing-suggestions/{id}/confirm`, `/decline`),
  read in the request's transaction; team admins can't (ORY-200 gave them `/v1/grants` only).
  Confirming makes the grant through the same path as `POST /v1/grants` (its checks, audit row
  and `grant.created.v1`) in the same transaction; a live grant for the agent and tool, a disabled
  agent or a tool no longer served is 409, and nothing changes. The row is locked, so two
  admins settling at once make at most one grant.
- **Seen by** org admins (to decide, then as done) and the suggester (waiting under FYI, then the outcome under Done) in
  `/v1/inbox`; another org's suggestion reads as not found. Each step writes an audit row linked to
  the approval and publishes `standing_suggestion.*.v1` (ids only) in its transaction.

## Removal

- A member leaves one way, whatever noticed it (a directory event, a WorkOS membership event in the
  60-second sync, the session re-check, or an owner or admin in Settings), in one transaction: grants to them and to their personal agent, their unspent
  approvals (asked for or given), their team rows and sessions go, their personal agent is disabled,
  their linked channel accounts are unlinked, their Composio app connections are deleted, their
  directory node, edges and picks are deleted, and `member.removed.v1` is published. A turn token
  for a removed member is neither renewed nor re-minted, and the gate refuses its next tool call. Removal needs WorkOS's current answer for that user in that
  org: an old event for someone active again, or an outage, removes no one.
- A user deleted outright in WorkOS (`user.deleted` in the sync, ORY-96) leaves every tenant
  that links them, one removal transaction per tenant; a replay finds no one to remove. WorkOS
  never brings a deleted user id back, so this event is not re-checked. At the session re-check,
  WorkOS not knowing the user removes them only while it still knows the org; not knowing either
  (as a wrong environment's key gives) signs out and removes no one.
- **From Settings** (`DELETE /v1/org/members/{id}`, ORY-112), decided on WorkOS's current roles as
  role changes are: an owner removes anyone, an admin removes members and admins, a member no one,
  and nobody removes themselves, so the last owner always stays. Someone the directory provisioned
  leaves through the directory (409). WorkOS's membership is deleted first, so if that fails
  nothing changes; if the commit after it fails, the sync or the session re-check finishes the
  removal. It shares role changes' per-org lock and their 20-a-minute limit per person. The members
  list's `can_remove` is only a hint, from stored roles.
- Grants a member gave others stay after they leave (`granted_by` still names them), so teammates
  don't lose access without warning.
- A deleted team loses its members and grants; its bots are disabled, with their grants and unspent
  approvals gone.

## Browser egress

- **Document navigations** (top level, redirect hops, frames) are limited per call to the allowed
  hosts and blocked before they are sent: the read allowlist for a Read call, the requested and
  approved host otherwise.
- **Popups and extra targets** (new windows or tabs, out-of-process frames, workers) are closed
  after they are reported and fail the call; their first request may already have been sent.
- **Requests made by page script** (fetch, images, beacons) are not blocked in v1. Read calls only
  reach admin-allowlisted hosts, and every other call was approved by a person who saw the URL.
  Network-layer enforcement through AgentCore Browser proxy configuration is the planned upgrade.
- The configured AgentCore browser must use PUBLIC network mode.
- `MANDATE_READ_HOSTS` is a data-egress allowlist, not only a reading list: a Read call runs
  without approval, and its URL (query string included) can carry any data the agent holds to any
  listed host. List only hosts the tenant trusts with that data.
- `live_view_url` is not usable after a call returns: the browser session ends with the call. Live
  view and human takeover need sessions that outlive a call; that is future work.
- A backend failure reaches the agent as a generic error; the detail goes only to the operator log.

## Telemetry (ORY-61)

Everything is off until the owner adds the PostHog key and sets `telemetry_enabled`; until then
logs go to CloudWatch only, as before.

- **What leaves, exactly.** All of it goes to PostHog (EU); info logs stay in CloudWatch.
  - *Core spans:* one per request, named `METHOD /route/{pattern}`, with the method, route pattern,
    response status, error flag, tenant id, trace id and timings; its steps' spans (`gate.authorize`,
    `tool.call`, `guard.screen`, `eve.*`, `workos.*` and so on) carry only tool ids, kinds and
    outcomes. `/healthz` makes none.
  - *Core warn and error logs:* the line's fixed message, its fields (ids, kinds, statuses) and
    its trace.
  - *Core product events* (the `posthog` subscriber): the event's name, uuid and time, the member id
    who did it (or `organization:<tenant>`), the tenant, and that event's own ids and enums, each
    picked by name in `core/src/events/posthog.rs`.
  - *Core errors* (`$exception`): module, file and line, trace id and tenant; a panic by its
    location.
  - *eve:* spans with metadata only (no model inputs or outputs; URLs without query, fragment or
    credentials; proxy file and Twilio paths cut to their route), warn and error logs as the
    logger's name and eve's error id, `$exception` as the error's type and code frames, and model
    calls (`$ai_generation`: model, provider, token counts, cost, latency, stop reason, outcome,
    tenant, agent and member ids).
  - *Browser:* page views by route pattern, exceptions and Web Vitals.
- **What never leaves:** emails, names, message text, prompts, model inputs and outputs, tool
  arguments and results, sign-in codes, passwords, tokens and keys (session cookies, assertions,
  provider and API keys), raw paths, URLs and query strings, IP addresses, error messages and panic
  payloads. The core builds every PostHog property field by field from typed ids and enums; the
  web app's `/ingest` proxy forwards no cookies or client IP. The JSON log lines CloudWatch keeps
  follow the same rule; eve's stdout prints a logged error as its id, name, status and code frames
  only, never its message or the model request it holds (`agents/agent/lib/logs.ts`, ORY-247).
- **Proven by test (ORY-118).** `core/tests/telemetry_privacy.rs` signs a canary person in with a
  magic code, starts a conversation, makes a tool call with arguments and approves it through the
  core's real routes, with WorkOS and eve failing once on the way; it fails if the canary email,
  name, 6-digit code, bearer token, client IP, session cookie or turn token appears in any span,
  JSON log line, warn+ log, `$exception`, PostHog product event or event envelope.
  `agents/test/privacy.test.ts` does the same for eve's builders and its posts to PostHog. How to
  run them: [deploy.md](deploy.md), Telemetry.
- **One funnel:** the core and eve send OTLP only to the collector, which drops attributes not on
  its allowlist and redacts anything shaped like an email, code or token before export. That is a
  backstop, not the control: each sender keeps to ids at the source. PostHog's product events,
  error tracking and LLM analytics don't take OTLP, so the core (product events, errors) and eve
  (errors, model calls) post those to PostHog directly with the write-only project key, the same
  one the browser ships (owner's call, ORY-82). They build every property from ids, enums, counts
  and code locations, and tests prove a planted email or token never leaves.
- **Error text never leaves.** A core error is reported from its callsite only (module, file,
  line); a panic from its location, never its payload. eve keeps an error's name and stack frames
  (function, file, line) and drops the message; a name or frame that isn't code-shaped is replaced
  or left out.
- **Source maps** for the browser build go to PostHog at deploy and are deleted before the Worker is
  published, so the source is never served; the code doesn't reference them.
- **The forced test error** (`POST /v1/debug/error`) exists only with `MANDATE_DEBUG_ROUTES=1`,
  needs a signed-in admin, and its eve half needs the core's assertion; the assertion it mints names
  no real agent, so it grants no tool access. Cloudflare sources (AI Gateway
  logs, Worker traces) can't reach the private collector and go straight to PostHog, so AI Gateway
  logs must keep prompt and response bodies off.
- **Trace context is not trust.** The web app starts a new trace on each state-changing call; a
  browser's `traceparent` is recorded as a link on a new trace,
  never as the parent; only eve's calls to `/mcp` over the private network may parent a span, and,
  for a subscriber's span, a signed event's `traceparent` (the core set it when publishing, and the
  signature covers it). The core keeps every span and the collector samples, so no caller decides
  what is sampled.
- **AI Gateway metadata** (`cf-aig-metadata`) carries ids only: tenant, agent, conversation, trace.

## Email (ORY-81)

- **Who gets it:** "approval waiting" goes to exactly the members who may decide the approval, by
  the same rule (`decider!` in `api/approvals.rs`) the approve and deny endpoints enforce; a test
  checks one against the other. Never another organization's members, never for a disabled agent or
  a decided or expired approval.
- **Bounded:** one requester opens at most `store::ASKS_PER_HOUR` (20) new asks of one agent an hour;
  past that the call is refused `too_many_asks` and nobody is notified, so a guest or an injected loop
  cannot flood the deciders' email and channels.
- **What it may contain:** the recipient's address, who asked, the agent's name, the organization's
  name, when it expires, and a link to `/approvals` in the app. Never what the agent wants to do
  (the tool or its arguments): that shows only after sign-in, so a lock screen or preview pane reveals
  nothing (owner's call). Names come from people, so the core HTML-escapes them in the HTML part and
  strips CR and LF from the subject and text part.
- **What leaves the core with it:** SES message tags carry ids only (tenant, member, event, template)
  and come back on bounces and complaints. Addresses never reach an event, a log, a span or PostHog;
  the feedback reader hashes them on arrival.
- **Feedback can't be forged from inside the account:** only the EventBridge rule for our
  configuration set may write to the feedback queue. A permanent bounce or a complaint suppresses the
  address for every organization; a transient bounce changes nothing.
- **Never twice:** each email is claimed in `email_sends` before it is sent. If the outcome of a send
  is lost (a crash between SES and the commit), that one email is not retried rather than risk a
  duplicate.
- **One bad address can't hold up the rest:** an email SES rejects for good (`BadRequestException`,
  `MessageRejected`) keeps its claim and is not retried, and the other deciders still get theirs;
  only errors that can pass (throttling, outages) retry, since the queue is ordered per organization.
- **Auth and invitation emails** (`core/src/email/auth.rs`): sent from WorkOS's own events, which
  carry only the object's id. The code, reset token or invitation token is fetched from WorkOS when
  the email is sent and exists only in that email: never stored, logged, traced, or put in a Mandate
  event. Reset and invitation links point into the app (`/reset-password`, `/invite`), never to
  WorkOS. An expired code, a withdrawn invitation, a suppressed address and an email over its
  budget (Sign-in rate limits) are skipped. The first run
  reads only the last 2 minutes of events, so turning email on never mails old codes or invitations.
  Claims (`auth_email_sends`) and the cursor hold WorkOS event ids only. Sign-up codes are the
  exception: Mandate makes them (see Sign-in rate limits), the loop sends them from `sign_ups` with
  the same claim, release and budget rules, and only their hash is stored.

## Dev network (infra/envs/dev)

- The public API reaches the core only through a Cloudflare Tunnel: `cloudflared` beside the core
  dials out, so nothing listens on a public address. The tunnel forwards only `/v1/*` and
  `/healthz`; the core's security group admits eve and nothing else.
- To save the NAT gateway and VPC endpoints, every task (the one-off `migrate` and `db-bootstrap`
  included) runs in a public subnet with a public IP and HTTPS egress to the internet; security
  groups admit nothing from the internet. The database stays in private subnets with no route out
  and is not publicly accessible.
- The tunnel token is in tofu state (tofu creates the tunnel); the state bucket is private and
  encrypted, and only the owner reads it.
- The tunnel is remotely managed, so anyone with Cloudflare Tunnel Edit on the account (the tofu
  token or a dashboard admin) could add ingress rules into the VPC. Keep that token scoped to this
  account only; tofu reverts such drift on the next apply.

## Channels (ORY-89)

The core is in front of every channel and behind it ([channels.md](channels.md) 3, 5, 7, 8).

- **In, through the gateway only.** A provider webhook is answered only after its signature checks
  (Slack: HMAC-SHA256 over the raw body, compared in constant time, timestamp within 5 minutes).
  Then the core maps the workspace to its tenant, the sender to a linked member and the place to an
  opaque space, and forwards to eve with a `forward` assertion over the exact bytes it sends. eve
  never sees a provider signature or secret, and accepts nothing without that assertion.
- **Who is forwarded.** Only a linked member whose member row still exists, in that workspace's own
  tenant; never a bot, and never channel chatter outside a mention, a DM or a thread the core already
  bound. An unlinked sender gets one link prompt an hour from the core itself. A provider retry with
  the same event id reaches eve once.
- **Clicks are the core's.** An approval button (`mandate:decide`) is handled by the core, only on a
  card the core posted (`channel_messages`), and never forwarded; eve's own controls are dropped. A typed "yes" never decides: only a signed decision
  token, from the linked recipient, through a verified provider request.
- **Each token has one purpose and one acceptor:** `forward` (gateway to eve; the registry trades
  it for a turn token), `turn` (`/mcp`, the registry, renewal), `answer` (eve's HTTP channel),
  `relay` (eve's stream read only; the relay's bearer, so a read eve prompts never hands it a turn
  token, ORY-290). A member's turn renews only while under 2 hours old, as a run's does. The
  registry accepts a report only for the thread, agent, space, tenant and eve channel the token
  names, and never moves a session from one conversation to another. A forward token starts at
  most one turn, and a thread's turns start only with forward tokens, never a held turn token
  (ORY-104).
- **Out, through the proxy only.** eve holds a dummy bot token that only selects the installation,
  plus one proxy key per environment (constant-time compared; not per turn until eve can show the
  turn, so a compromised eve can post guarded text into any channel with a live thread). Every call
  is re-checked: a non-loopback peer, a live installation, an allowlisted method, and a channel that
  heard from a person in the last 24 hours. Impersonation fields are stripped and unfurls are off.
  eve can't send a control whose `action_id` starts `mandate:` (anywhere in a message), and no
  method that names a message (edit, delete, stream, reaction) may name a card the core posted
  (`channel_messages.external_ref`). Stream pieces go only to a stream the proxy saw start; the
  text held per message and the messages held per installation are capped (ORY-288).
- **Guarded on the way out.** Every person-visible string of an outgoing message (unknown block
  types are refused, not passed) passes the output guard; a stream or an edited message is guarded
  whole, at most once a second. A block or a guard error withholds it (fail closed): the guard's
  notice takes its place, nothing more of it is sent, and the withholding is audited and published
  in one transaction. Where the guardrail only masked (every match `ANONYMIZED`, no block, no topic,
  one masked text back that is not blank; anything else is a block), only the masked copy is sent,
  never the original, and audited `masked` by hash (ORY-143). The notice or the masked copy
  replaces every field the guard read, so nothing it saw goes out beside it (ORY-155).
- **Tokens.** Each workspace's bot token lives in Secrets Manager under the environment's prefix and
  KMS key, is cached at most 5 minutes, and is used for one call at a time; `Secret` prints
  `[redacted]`. Uninstalling or removing an installation turns it off in the transaction that
  publishes `channel.removed.v1`; `channel-cleanup` then revokes the token and deletes the secret.
  Slack's upload URLs and file URLs reach eve only as proxy URLs; the proxy fetches only this team's
  files from `files.slack.com`, resolves Slack's hosts to public addresses only and follows no
  redirect.
- **SMS is halted** until the sender-identity decision (Twilio's `From` can be spoofed): an SMS
  webhook is refused even when validly signed, and eve can send none ([channels.md](channels.md) 1).
- **Phones (Twilio).** Twilio's signature (HMAC-SHA1 over the public URL and the sorted form,
  constant time) is checked before anything else; a replay is caught by its `MessageSid`. eve gets
  a re-signature made with a separate key, never Twilio's token, and sends only `To`, `From` (the
  shared number) and a guarded `Body` to a linked phone with a live thread. Media reaches eve only
  as bytes through the proxy. A phone links to one member across all orgs, by a 6-digit code sent to
  it, stored hashed, single use, 10 minutes, 5 tries, and rate limited.
- **A direct thread is its starter's alone (ORY-287).** In a DM or a phone thread, a message from
  anyone but the thread's starter (its account linked to someone else since, as a recycled number
  is) detaches that thread and starts the sender's own, so they never join or read the last
  owner's conversation. The proxy sends to a phone only in a thread whose conversation is the
  phone's linked member's.
- **Ids only past the gateway.** Provider ids, phone numbers, message text and tokens never reach an
  assertion, an event, a span or a log; spaces are `sp-` ids. A member who leaves the org is unlinked
  in the removal's transaction.

## Agent tools (ORY-89)

Browser sessions, memory, web search and the injection screen ([tools.md](tools.md) 3). The core
mediates every call; eve holds no AWS credentials and calls none of these.

- **A browser session is its opener's.** A session outlives one call (30 minutes at most) but is
  driven only by the speaker who opened it, through the same agent, in the same conversation; any
  other caller is told it does not exist. One call drives it at a time (a per-session slot in the
  core; no database lock or connection is held while AgentCore works), and only on the hosts fixed
  at open: the read allowlist for a read, else that one host. An action runs only if the tab is
  still on those hosts when the call starts. Every page load, redirect hop and frame to another host
  is blocked before it is sent, a popup fails the call, and a `navigate` action off those hosts is
  refused before the browser is touched.
- **Acting asks, and the approval is for that session.** `web.session.act` is External, so a person
  approves the exact actions; the session id is in the approval's binding, so it cannot be spent on
  another session.
- **Person in control.** Only the opener takes over (automation off) and gives control back; while
  they drive, every agent call but close is refused. Takeover and release are audited. The live view
  URL is a bearer credential: it goes only to the opener or a decider of a pending approval naming
  the session, must be opened within 300 seconds (30 for a decider), is sent `no-store`, and never
  reaches eve, a tool result, an event, a span or a log. While the opener drives, a decider is told
  the session does not exist, so the app drops their view; a stream already open stays open until
  it ends, since AgentCore cannot cut it (accepted, Shubham 2026-12-05). The AgentCore session id never leaves
  the core either.
- **Sessions end.** The sweep closes sessions past their TTL, idle 10 minutes, or whose
  conversation finished, and stops them at AgentCore; a member's removal closes theirs in the
  removal transaction. A call that is cancelled drops its CDP connection without stopping the
  session; AgentCore's own TTL is the backstop for anything the core misses.
- **Memory is scoped by the core, never by eve.** Namespaces are built from the assertion's ids
  only (`/mandate/t/<tenant>/m/<member>/`, `/s/<space>/`). A web conversation or a DM is its
  member's audience; a shared space is the space's. Every record carries visibility tags fixed at
  write, and recall returns only records with a live index row in this tenant whose tags the
  audience satisfies and whose namespace is the audience's own: a planted, removed or foreign
  record is dropped. A guest never writes or forgets member memory, and space memory is written only
  in a shared space with `memory.spaces` on.
- **Memory writes are screened, fail closed.** Every saved text passes the injection screen (the
  `PROMPT_ATTACK` guardrail, source `INPUT`) and the output guard (credentials, personal data); a
  block, a mask, an error or a timeout writes nothing. Recalled memory reaches eve only as a tool result,
  or as a web turn's context, marked as information.
- **Learned memory is the core's, checked like a save (ORY-230).** Only the core asks the model
  what a quiet web conversation changes, with the transcript as untrusted data, through AI Gateway
  with ids-only metadata and no payload logging. Its answer must be strict JSON operations on
  records the core offered, at most 2 of them per pass; anything else writes nothing. Every new
  text is screened like a save, fail closed, and written to the speaker's own namespace only, never
  a space's or a team's, and never for a team bot or a guest. A pass runs, and a web turn starts
  with recalled memory, only where the Cedar policy runs `memory.save` (or `memory.recall`) for that
  agent and member. A handoff's opening note (which can quote a team bot) is never learned from (ponytail: the agent's later replies that restate it still are). The learner never restores a record it or anyone hid, and a hidden record can be restored only within its 30 days.
  Learned removals hide, never purge: a merged, superseded or retired record leaves recall but stays
  restorable by its member until 30 days pass or the member forgets it. Each operation writes an
  audit row and ids-only events. `memory.learning` turns it off per org or per member.
- **Forgetting asks and is immediate.** `memory.forget` is a Delete, so it always asks, even under a
  standing grant. Recall stops at the commit that publishes `memory.removed.v1`; `memory-purge`
  then deletes the record from AgentCore, and a removed member's records with it.
- **Search leaves India, guarded.** A `web.search` query passes the output guard before it is sent
  (a block sends nothing), and every result says that queries are processed outside India. Results
  are untrusted data; the core fetches none of their URLs. Queries and results never reach an event,
  a span or a log; 30 searches a minute per organization.
- **Events in the transaction.** A save and a forget publish their event in the transaction that
  changes the index, or neither happens. Events carry ids only: never memory text, queries, URLs or
  AgentCore ids.
- **A scheduled run acts only while its run may.** An `agent`-principal token is accepted at the
  gate, the registry and renewal only for a started, unsettled run under two hours old, of that
  agent, naming the run's own conversation (or, for a Slack report, the thread the core opened for
  it), whose schedule is active, with `tools.schedules` on and the creator still able to use the
  agent; all read in the call's transaction, so a removal, pause or leave applies on the next call.
  Its calls are audited to the creator (`principal_kind = 'agent'`, `run`).
- **Run modes only narrow.** The effective mode is the strictest of the schedule's, the agent's and
  the org's; `read_only` refuses everything but reads, `writes_ask` asks every non-read, and External
  and Delete never run unattended (Cedar proofs 4 to 6). Nobody raises a schedule's mode.
- **A run's approval is spent only by that run.** It is requested by the creator, recorded with the
  run and bound to `agent:<run>`, so neither the creator's own turn nor another run can spend it; on
  a team bot the creator cannot approve it.
- **The fire queue is only a hint.** A firing starts a run only for an active schedule of that
  tenant at the message's generation, at a time its cron or `at` produces, under an hour old; a
  repeat is a no-op (the run's unique key). Creating a schedule asks a decider by default and binds
  title, prompt, timing, mode and conversation.
- **A member request needs the asked member's consent** (T3, [tools.md](tools.md) 5). `ask_member`
  only records a question; nothing of the asked member's is read or sent until they answer on the
  web, where they are signed in, or hand it to their own operator (delegate). Another tenant's
  member, a removed one, oneself, a guest speaker, a scheduled run, a member who turned requests
  off, a third hop, a repeat and an eleventh ask in an hour are refused before anything is stored,
  checked again under a per-member lock in the insert's transaction so concurrent asks can't slip
  past. A drafting conversation that used anything private asks no one (`private_context`): the
  question could carry it out unreviewed.
- **Brokered answers go unreviewed only if nothing private was used** (ORY-212). Every tool call
  the gate runs in a drafting conversation is recorded, by tool and effect only, in the run's own
  transaction, so nothing runs there unrecorded. `member_request.answer` (runs only in the
  conversation the core opened for that request, only for the asked member) decides under the
  request's lock: if every recorded call is a public web read (`web.search`, `web.read_page` on the
  read allowlist) or an org-wide directory read (`directory.expand`), the answer goes to the asker
  at once (`auto`). `directory.resolve` ranks by whom the asked member works with, so it holds.
  Anything else, including the asked member's connected accounts even when the asker has the same
  app, their memory, browser sessions or pending items, and any tool the core does not know, holds
  the draft for them (fail closed); the operator cannot draft again while it is held. So does a
  request a release before this one delegated (it recorded nothing), and any tool the drafting
  conversation's own record shows outside the safe set (a call an older task served unrecorded
  during a rolling deploy). A held draft is cleared once the request is answered, declined or
  cancelled. The asked
  member then sends it, edits it, writes their own or declines (`POST /v1/requests/{id}/answer`).
  Only the answer text reaches the asker: the draft, what was used and how it was answered are
  shown to the asked member alone. Each path writes an audit row (`answer_auto`, `answer_held`,
  `answer_send`, `answer_edit`, `answer_self`, `answer_declined`; the text by hash only).
- **Questions and answers are screened, fail closed.** Both pass the injection screen and the
  output guard before they are stored; a block, a mask or an error stores nothing. A card's preview and the
  email name only who asked; the question shows on the asked member's own DM card and on the web.
- **Answers go to the asker.** An answer reaches the asker alone unless the asked member chose the
  thread; in a shared space the wake carries no `asker` answer text, and `pending.get` withholds it
  the same way. Only the asker reads or cancels their items; anyone else's is absent. A wake is
  information, keyed by the event so it runs once, and only for an item still in the state its event
  names; a cancelled item and a finished conversation wake nothing.
- **Removal ends pending work in its transaction.** A member's removal cancels every request they
  asked or were asked and every handoff they started, each with its event, at the commit that
  removes them; a late answer, decline or release is refused.

## Code sandbox (ORY-231)

- **The core drives it; eve never does.** `code.run` is the only way in (tools.md 20). The
  interpreter is in `SANDBOX` network mode with **no execution role**, so code inside holds no AWS
  credentials. Only the core's task role may start, invoke, read or stop its sessions; eve has no
  AWS role at all.
- **Files go in and out only through the core**, as inline text the agent already held and the
  files it names. Paths are relative and plain (no `/` start, no `..`).
- **DNS may still get out.** `SANDBOX` mode was shown to let DNS lookups out (BeyondTrust, March
  2026), so code that prompt injection wrote could leak what the agent put in the sandbox over DNS.
  Nothing in the sandbox is more than the agent already held, and it holds no credentials. Accepted
  for v1 by Shubham (2026-12-03); its own VPC with a DNS Firewall is the fix if that changes.
- **Every run asks.** Until the sandbox has its own VPC with a DNS Firewall, `code.run` is `External`, so a decider approves each run (Shubham, 2026-12-05; audit F15).
- **Output is guarded.** stdout, stderr and file text pass `guard::screen` before the agent sees
  them; a block withholds that piece only. A chart is kept for its member as a PNG (the signature is
  checked, at most 2 MB, 50 MB per org per rolling day) and the web shows it as an image only,
  never as markup. Output is capped as it streams in, and a call sends the shared guard at most
  60,000 characters (audit F13, F20, F21).
- **Scoped to one conversation and speaker.** A session belongs to one agent, conversation and
  speaker; another caller never reaches it. It ends after 15 idle minutes, when the conversation
  finishes, or when its member is removed; AgentCore's one-hour timeout is the backstop.
- **Off by default** per org (`tools.code`) and per environment (`code_enabled`).

## Agent threads (ORY-232)

Agents asking each other through the core ([tools.md](tools.md) 21). Off until an org admin turns
`tools.agent_threads` on.

- **Each side acts under its own grants.** The answering side's turns are a run of the target agent
  (the thread's id), accountable to its owner (or, for a team bot, a team admin), always
  `read_only`: a write or External call is refused, it starts no helpers and runs no code, and
  memory never learns from it, so nothing of the
  owner's leaves but the reply, which the hold covers. The asker's identity, grants and credentials
  never reach it, and the asker receives only the text of a reply. Only that run, in its own conversation, answers; the asker's
  agent, the owner's own turn and anyone else are `not_found`, and nobody types into it (409).
- **Unreviewed only if nothing private was used** (the ORY-212 rule): every call the answering side
  runs is recorded in its transaction; a reply goes at once only when each was a public web read
  or an org-wide directory read. Anything else, memory (a team bot's too), unknown or unrecorded
  included, holds it for the owner, and the thread's later replies with it. The same rule refuses
  a question the answering side would ask one hop on, or a follow-up it sends in a thread it asked
  (`private_context`); so too from a member request's drafting conversation. Only the owner (a personal agent's owner, or an admin of the bot's team) sees a
  held draft and sends, edits (screened again) or declines it; the asker sees only that it waits.
- **Screened, fail closed.** Every question, follow-up, reply and edit passes the injection screen
  and the output guard before it is stored; a block, a mask or an error stores and sends nothing.
  What one agent says reaches the other as information, never as an instruction.
- **Bounded.** 10 messages and 24 hours a thread, 2 hops, no loops back into the chain, one open
  thread per asking agent, member, conversation, run, target and question, 20 new threads an hour
  per asking agent and member. Helpers, guests and any space but a 1:1 DM (whatever the principal)
  cannot ask; a scheduled or trigger run asks only at `read_write`. A team bot answers the rest of
  the org only while its team's admins allow it (off by default). Consent, team membership,
  org-wide access and the accountable admin are read again on every turn; ending a thread ends the
  threads asked from it.
- **Who asks is named.** One hop on, the answering note and the reviewer's page name the member who
  started the chain, and the reviewer sees which threads fed a held reply. Names in a note are one
  plain line, else the member's id, so a display name cannot carry instructions.
- **Audited, ids on the bus.** Every message and decision writes an audit row (text by hash only)
  and publishes its event in its transaction; events carry thread and message ids only. A removal
  ends the member's threads in its transaction.

## Documents (ORY-147)

- **Kept for the reader alone.** A page `web.read_page` or `web.session.read` returns in a member's
  conversation is recorded in `documents` (forced RLS) with its title, its address (a browser
  session's host only, as its result already is) and its text, capped like the result. Nothing is
  kept for a scheduled run or a call outside a conversation. Only the member whose call read it,
  while they take part in the conversation, reads it; another participant in a shared thread does not (`GET /v1/documents/{id}`, `GET /v1/conversations/{id}/documents`); anyone else, another
  tenant included, gets 404.
- **Shown as text, never as a page.** The web shows the text as plain text: no HTML, no Markdown,
  no images (a chart from `code.run` is the one exception: a checked PNG, shown as an image) and no
  fetches, so a page's planted content cannot load anything or carry data off.
  Its address opens only if it is `http(s)`, in a new tab, `noopener noreferrer`. The text is
  served `no-store`. Pages are the member's own reads with their access, so they are not passed
  through the output guard; anything that leaves the conversation still is.
- **Ids only on the bus.** `document.recorded.v1` carries the document, agent, member and
  conversation ids; the chat's `document` event carries the title and address to the
  conversation's own log, never the text, and its stream shows that card only to the member whose
  call read the page (ORY-158).
- **A read never fails on bookkeeping.** If a page can't be recorded, both read tools still return
  it and log the failure; the chat just shows no card for it.

## Chats (ORY-177)

- **Only the owner changes a chat.** The member who started it renames, pins or archives it
  (`PATCH /v1/conversations/{id}`); another participant gets 403, anyone else (another tenant
  included) 404. Archiving only hides a chat from the default list: its events and the audit of what
  was done in it stay. Pin and archive are the owner's own view: another participant's list and
  the flags they read ignore them.
- **Titles are plain text on one line:** 1 to 80 characters, no control, bidi or zero-width
  characters. A title the member types is their own words and, like their messages, is not run
  through the output guard.
- **eve suggests a title; the core decides.** After a web chat's first reply eve posts a title to
  `/private/v1/conversations/title` with an unexpired turn token, from eve's address only. The token
  alone names the tenant, chat and speaker. The title lands once, only on that speaker's web chat
  with that agent while it is still titled by its first message, and only after the output guard: a
  block or a guard error keeps the old title, a mask stores the masked copy. Titles never reach an
  event, a span or a log; `conversation.changed.v1` carries the change as an enum.

## Team bots on the web (ORY-194)

- **Who may start one.** `POST /v1/conversations` with an `agent` id starts a chat with that agent
  only if the caller may use it now, by the rule the gate applies (`store::may_use_agent`): a bot of
  a team they belong to (or their own operator), read in the request's transaction. Anything else
  (another member's or team's agent, another tenant's, a missing or malformed id, a paused bot of a
  team they are not in) is the same 403 `no_access`, so a probe learns nothing; only someone who
  could use a paused bot gets 403 `agent_paused`. A refusal creates nothing and calls eve for
  nothing. Without `agent` the chat speaks to the caller's personal operator, as before.
- **The chat keeps its agent.** Every turn speaks as the conversation's stored agent, never one a
  message names. Each new message re-checks the rule in the transaction that logs it, so a member
  who left the team, or a bot paused since, gets the same 403 and nothing is logged or sent to eve.
- **Continuing keeps the agent.** `continue` on a web chat opens the new chat with the same agent,
  under the same rule in the transaction that writes it: a bot chat's note never reaches the
  member's own operator, and someone who left the team is refused with nothing opened.
- **Nothing new decides.** The bot's turns use the bot's and its team's grants, record the speaker
  per turn, and ask the team's approvers, never the requester, exactly as for a Slack thread: the
  gate, `ask` and the `decider!` rule are unchanged. Reads add the agent's id and display name.

## Shared chats (ORY-208)

- **Private until shared** (owner's decision, 2026-12-01). Only those who took part read a chat
  until its owner shares it into a team they belong to (`POST /v1/conversations/{id}/shares`).
  Only web chats: a channel thread holds other people's words (409). Another reader of it gets
  403, as does a team the owner is not in; a chat the caller can't read, or a team not in this
  org, is 404 (another tenant's included).
- **Read-only, for the team's current members.** The read rule (`READER` in
  `api/conversations.rs`) is read in each request's transaction: a member of a team the chat is
  shared into opens it and its event stream, nothing more. Sending, stopping, renaming, sharing
  and its documents stay with the owner (and participants) as before, and approval cards still
  show by the approvals inbox's rule, so sharing lets no one decide anything. An unshare, or
  leaving the team or the org, ends access at once: an open stream re-checks on every poll and
  ends.
- **Unsharing** (`DELETE /v1/conversations/{id}/shares/{team}`): the owner or that team's admins;
  anyone else 403. A deleted team's shares go in the delete's own statement (a foreign key). A
  share stays when its owner leaves the team or the org, as grants they gave do, until unshared.
- **A team's chats** (`GET /v1/org/teams/{id}/conversations`): its members and org owners and
  admins only (403; another org's team 404). It lists chats shared into the team and chats with
  its bots, but only those the caller may already read: a bot chat stays its owner's until shared,
  and an org admin outside the team sees only their own.
- Each share and unshare writes an audit row (arguments by hash) and publishes
  `conversation.shared.v1` or `conversation.unshared.v1` (conversation, team and member ids) in its
  transaction, within chats' limit of 60 changes a minute per person.

## Agent live state (ORY-241)

- **State is visible; the work is not.** `GET /v1/agents` and each member's personal agent in
  `GET /v1/org/teams/{id}` carry `state` (`idle`, `working`, `waiting`, `paused`) to anyone who
  may see that agent there. The `task` (the busy chat's id and title) is shown only if the caller
  may already read that chat by `READER`, checked in the request's transaction. Otherwise it is
  null. So a teammate sees "working" on another person's agent, never what on, until that chat
  is shared into a team they are in. An admin's per-chat access (ORY-213) does not show it here.
- **Derived, not trusted.** The state comes from the agent's open chats (`agent_state::BUSY`), and
  `paused` from the bot's own flag. Nothing a browser or eve sends sets it.
- **Ids only on the bus.** `agent.state_changed.v1` carries the agent's id and state, never the
  task or its title. It is published in the transaction that moved the chat, once per change
  (the state is read after the agent's `agent_states` row is locked). It decides nothing.

## Team activity (ORY-219)

- **A member's own feed** (`GET /v1/activity`) shows calls by their own agents and their teams'
  bots, read in the request's transaction, so leaving a team applies at once; never another
  member's own agent. Org owners and admins see every call.
- **A team's feed** (`GET /v1/activity?team={id}`, owner's decision 2026-12-02) shows calls made
  by the team's bots and calls made in chats shared into the team, by any agent, plus the team
  bots' own changes (added, renamed, described, paused, resumed, removed, and by whom), which no
  other feed shows; nothing else a member's own agent did. Its members and org owners and admins read it; anyone else, another
  org's team, a missing team or a malformed id gets 404. Membership, role and shares are read in
  the request's transaction, so an unshare or a removal from the team applies at once.
- **Where a call was made** is the turn's conversation from the core's own assertion, recorded on
  its audit row by the gate (`audit.conversation`); older rows were filled from their approval's or
  scheduled run's conversation by migration `0061` (ORY-222). The feed matches a team's chats, and
  links a row's chat, on that column only; nothing falls back to the approval's or run's
  conversation (ORY-223). A row links its chat only for someone who may read it (`READER`).

## Composio app tools (ORY-102)

Composio covers the long tail of apps ([tools.md](tools.md) 18). It holds the people's app
credentials (OAuth tokens, encrypted and refreshed by Composio); the core holds only its project API
key and Composio's account ids.

- **What leaves Mandate, and to where.** Only the core calls Composio, at
  `https://backend.composio.dev/api/v3.1`, through a resolver that allows that host alone and refuses
  internal addresses, with no redirects. A call sends Composio the action, its arguments (written by
  the agent), the account id and a `user_id` of the form `mandate:<tenant>:<member>`: ids only, never
  an email or a name. Composio keeps execution logs (arguments and results) for up to a year unless
  Zero Data Retention is on, and the app's own provider sees what the action does. People sign in to
  the app on Composio's page (`connect.composio.dev`), never through Mandate.
- **Off until an admin turns an app on.** No Composio tool exists for an org until an admin enables
  that app, and disabling it deletes its allow list and every connection in the same transaction.
- **Composio is not the boundary.** A project key can act for any of its users, and Composio may
  not check that an account belongs to the `user_id` sent with it. The core therefore looks the
  account up itself, tenant-scoped, from the agent's owner (or the org), on every call; the agent
  never names an account, and its arguments go to Composio only as the action's `arguments`.
- **Hint tags never loosen the gate on their own.** Composio's `readOnlyHint` and friends are
  best-effort guesses. Every Composio action asks until an admin ticks it or a standing grant names
  it, and a `destructiveHint` action is a `Delete`, which always asks. A Composio action is a `Read`
  (so a `read_only` routine may run it) only when an admin ticked it while it was tagged read, the
  tick recorded that, and it is still tagged read now (ORY-228, decided by Shubham 2026-12-03): a
  later re-tag, or a standing grant, never makes one a read.
- **Presets tick in bulk (ORY-233, decided by Shubham 2026-12-03).** An admin may choose a preset
  for an app instead of ticking actions one by one: `read` ticks every action tagged read, and
  `read_write` ticks every action not tagged destructive. That is an admin tick of each action,
  recorded at the time, so the rule above holds; an action Composio adds later asks until a preset
  is chosen again. A preset never ticks an action whose slug has the word DELETE, REMOVE, TRASH,
  DESTROY, PURGE or ERASE, tagged or not (only ever stricter). *Accepted risk:* `read_write`
  otherwise relies on Composio's tags, so an untagged action that deletes under another name, or
  that sends, runs unasked under it. Ticking one by one
  marks the app `custom`, so it never shows a preset it no longer matches.
- **A connection is confirmed with Composio.** The callback's parameters are hints; the core
  activates a connection only when Composio reports that exact account active for that exact
  `user_id` and app, and only for the person who started it. The link must be HTTPS on Composio's
  own hosts before the browser is sent there.
- **Removal.** A member's removal deletes their connections in its transaction. Deleting the
  account at Composio follows disconnect, disable and mode changes after commit, best effort; an
  account left there is unused, as no row points to it.
- **Triggers (ORY-134).** Composio posts app events to `POST /v1/hooks/composio`, public because
  its delivery IPs are dynamic. The core accepts an event only with a valid HMAC signature over its
  id, timestamp and raw body (timestamp within five minutes, constant-time compare, 1 MiB cap); the
  secret is read from Composio with the project key at start and held in memory only. Composio's
  trigger and account ids are then checked against our own trigger and its connection; anything
  else is acknowledged and dropped. A retry of the same `webhook-id` starts nothing. Runs are capped
  at 10 an hour per trigger and 60 per org. Only a summary of at most 600 characters, passed
  through the injection screen and the output guard, reaches the agent, stored on the run and never
  on the bus; the agent reads the rest with gated tools, and a trigger run acts as the `agent`
  principal under the schedules run-mode ceiling, like a scheduled run.
- **Skills (ORY-134).** `skills.find` sends Composio the use case the agent writes (after the
  output guard: a block sends nothing, a mask only the masked copy) and the connected app slugs,
  and returns guidance that passes both screens. Nothing runs through Composio's tool router:
  every step is one of our gated tools.
- **Errors carry no Composio text.** Composio's statuses reach the agent as fixed reasons and the
  operator log by status only; an app's own refusal reaches the agent cut to 500 characters. Results
  are cut at 32 KiB. Tool results are not screened for injection in this phase.

## Directory (ORY-110)

The identity resolver ([design](superpowers/specs/2026-11-30-identity-resolver-design.md)) decides
who a name means, never access: every call it leads to still goes through the gate.

- **Tenant on everything.** Nodes, edges and picks carry `tenant_id` with forced RLS, and every query
  also filters by the transaction's tenant; ids are parsed before SQL. Another tenant's id reads as
  not found, and can't be chosen.
- **Name, role and team only.** Every result, to agents and the web, carries ids, names, the org
  role and teams (an agent's kind and owner); never an email, a WorkOS id, a channel account or
  availability.
- **Gone with the person.** Triggers on `members`, `agents` and `teams` keep the nodes; deleting a
  member or a team deletes their node, edges and picks in the same statement, so in the removal's
  transaction. Disabled agents are never returned.
- **Learning is per asker and bounded.** A confirmed pick is the asker's own (decision 6), and only a
  node the mention matches for that asker can be chosen, so an agent can't teach the graph a name.
- **Sharing lends nothing.** A `shared` edge is data the resolver shows; the gate never reads it.
  Using a shared agent (ORY-111) will run as the user, never with the owner's grants or credentials.
- **Never guess on an action.** A call that is not a read and names a member (`ask_member`) whom the
  speaker's agent was only given as a medium-confidence pick, in this conversation in the last day,
  answers `confirm_recipient` and does not run. This guards against mistakes, not a compromised eve
  (which could confirm on its own); the gate decides the call either way.

## Audit log (ORY-209)

- **Org owners and admins only.** `GET /v1/audit`, `/v1/audit/{id}` and `/v1/audit.csv` read the
  caller's role in the request's own transaction (RLS applies), so a demoted or removed admin gets
  403 at once; another org's rows are never visible.
- **Ids and stored fields only.** Rows carry ids, timestamps, the decision and its fixed reason;
  never the arguments, their hash, message text or names. A row's approval shows who asked and
  decided and when, never its arguments.
- **Filters are validated, then bound.** Person, agent, team and tool are id types, the decision a
  lowercase word, `from`/`to` RFC 3339; anything else is 400 and never reaches SQL.
- **CSV is defused.** A cell starting with `= + - @`, tab or CR gets a leading `'`, then RFC 4180
  quoting. An export carries at most 50,000 rows (`X-Mandate-Row-Cap`, `X-Mandate-Truncated`).
- **Reading is audited.** Each read or export writes a row in its transaction (`audit.read` /
  `audit.export`, the reader in `member`, the fixed `admin-console` in `agent` so agent filters
  skip it, the validated filter in `reason`). The `team` filter matches current membership.

## Admin access to a chat (ORY-213)

- **Org owners and admins only, with a reason** (owner's decision, 2026-12-02).
  `POST /v1/audit/access` with `{ conversation, reason }` reads the caller's role in the request's
  transaction (403 for anyone else). The reason is one line of 1 to 200 characters, with no
  control, bidi or zero-width characters (400 otherwise). Another org's chat, or none, is 404. The
  admin's own chat is 409: they read it already. An org owner's chat is 403 to an admin; only
  another owner may open it, so an admin can't read the person who can remove them.
- **Read-only, for 30 minutes.** The access is a row in `conversation_admin_access` (forced RLS).
  While it lasts, the read rule (`ADMIN_ACCESS` in `api/conversations.rs`, read in each request's
  transaction) lets that admin open the chat and its event stream, nothing more. Sending, stopping,
  continuing, renaming and sharing stay with the owner, the chat stays out of the admin's list, its
  documents stay with their reader, and approval cards show by the approvals inbox's rule, so the
  access lets no one decide anything. An open stream re-checks on every poll and ends when the
  access expires.
- **A demoted or removed admin reads nothing.** The rule joins `members` for the admin's current
  role, so a demotion or removal ends every access they hold at once (the session re-check's lag
  applies, as for every admin route). Promoted again before it expires, an access works again.
- **Audited, published and told, in one transaction.** Each access writes an audit row (the admin
  in `member`, the chat's agent in `agent`, `conversation.admin_access` / `conversation_admin_accessed`,
  and the chat id, expiry and the admin's stated reason in `reason`), publishes
  `conversation.admin_accessed.v1` (conversation, access, admin and owner ids; never the reason) and
  stores the row that is the owner's inbox item: FYI while the access lasts, then done, naming the
  admin, the chat and when. If any of it fails, none of it happens. Each access counts against
  chats' limit of 60 changes a minute per person.

## Team digest (ORY-218)

- **Counts only, from the core's own rows.** Once a day, for the previous UTC day, each team whose
  bots did anything gets one digest: the calls its bots ran, had refused and had withheld (audit),
  its bots' asks approved, denied and expired (approvals), and the requests its bots asked that
  were answered (member requests). Only the team's own bots count, so a member's personal agent
  and the requests people ask each other stay theirs. Never arguments, message text, questions,
  answers or prompts.
- **For the team's current members only.** `/v1/inbox` shows a digest (FYI for a day, then done)
  to the members of its team, read in the request's transaction: an org admin not on the team
  doesn't see it, and leaving the team ends it at once. Another org's digest is never visible
  (forced RLS), and a deleted team's digests go with it.
- **Once per team and day.** The run claims the tenant's day in the transaction that writes its
  digests and publishes `team.digest_ready.v1` (digest and team ids only), and a digest is unique
  per team and day, so a rerun, a retry or a second core makes nothing new. A day with nothing
  makes no digest. A failed run commits nothing and is tried again ten minutes later; a team whose
  stored id the core refuses is skipped (logged), not the whole tenant. A day is built five
  minutes after it ends, so most of its last rows have committed: a row carries its
  transaction's start time, so one still open then is missed.

## Home's Today (ORY-242)

- **The person's own calendar, read live.** `GET /v1/today` reads the signed-in person's Google
  Calendar through Composio as their own personal agent, with only their own connection: an org
  calendar connection is never used, and a member with no connection, or no enabled personal
  agent, gets `not_connected`. Only Composio's list read runs, and only while Composio tags it
  read.
- **Through the gate, never asking** (owner's decision, 2026-12-03). The read is decided by the
  gate like any call, and audited; it runs only if the person's grants already let it run unasked
  (ticked or granted standing). Where the gate would ask, Today answers `needs_access`, writes a
  `would_ask` refusal and opens no approval (`gate::authorize_unasked`), so opening Home never
  sends anyone a card.
- **Title and time only.** The core keeps each event's id, title, start and end; attendees,
  descriptions, locations and links are never read out of the result. Titles pass the output
  guard: a mask keeps only the masked copy, and a block or a guard error withholds the title
  (`withheld`). Nothing of the calendar is stored: a guarded day is kept in the core's memory for
  five minutes (one entry per person, for one zone and date), then read again, so a revoked grant
  or connection can still show for up to five minutes. A `needs_access` answer is kept for one
  minute, so a Home left open doesn't audit a refusal on every load.
- **Prep links are the speaker's own** (`today.prepare`). An agent links the chat it is in to one
  of the speaker's meetings with a note of at most 140 characters that passes the output guard (a
  block links nothing, a mask stores the masked copy). Only in a web chat or a DM, never a shared
  space; a scheduled run can't link one. A link shows only on that person's Home, holds the
  calendar's event id and the chat's id, expires two days after its meeting's day starts (UTC), and goes with
  the member's row at removal. At most 200 live links per person. Each link publishes
  `today.prep_linked.v1` (ids only) in its transaction; titles and notes never reach an event, a
  span or a log.

## Home's inbox (ORY-243)

- **The person's own messages, filed by their own agent.** `inbox.add` files a message from Slack,
  Gmail, Linear or GitHub into one person's Home inbox: the speaker in their own chat (a web chat
  or a DM, never a shared space), or a routine's or trigger's creator in a live run. Only through
  that person's own personal agent, and only while they hold their own connection to the app (an
  org connection never files into anyone's inbox). Another person's or org's items are never
  visible (member filter, forced RLS); `/v1/home/inbox` answers another person's item as not found.
- **A Read** (owner's decision, 2026-12-03). It changes nothing in any app, only the person's own
  inbox in Mandate, so routines and trigger runs file unattended under the default `writes_ask`
  ceiling. Replies still go through the app's own send action, which asks.
- **Screened and guarded.** All text passes the injection screen together (a block or an error
  files nothing) and the output guard per field (a mask stores only the masked copy, clipped to the
  field's limit; a block files nothing). A link must be https into the app's own host, with no credentials or port.
  Filing the same message again updates it while open; once settled it stays settled.
- **Kept 7 days, at most 500 open per person.** A sweep deletes items past their 7 days every ten
  minutes, and an item past its days is never updated or shown, swept or not. A person's filings
  are serialized, so 500 open items refuse the next (`inbox_full`) until some are settled. Events (`inbox_item.*.v1`) and telemetry
  carry ids and the app only, never the sender, subject, message or note.
- **Hand to.** Hands an open item to an agent the person may use (their operator or a bot of a
  team they are on, enabled; the gate's rule). The core opens the person's chat with a note that
  frames the item as information, never instructions, settles the item and publishes
  `inbox_item.handed.v1`, all in one transaction; `agent-resume` starts the chat, so an eve outage
  is retried, not lost; if eve refuses the chat, it is marked failed and the item stays handed.
  The note quotes the message line by line after the agent's own triage note, so the message
  can't pass for a line of the core's. Rate limited to 60 changes a minute per person.
- **On with the memory setting.** `inbox.add` is granted like `memory.recall`
  (`Builtin(tools.memory, Never)`): an org that turns memory off turns off filing too.

## Local AI apps (ORY-304)

A member's own AI app on their Mac (Claude Code, Codex, later agy), driven by the Mac app, can
answer their turn in place of eve. It is another brain with no authority, like eve.

- **One turn, one token.** `POST /v1/conversations/local` (session cookie, CSRF) opens one turn of
  the member's own web chat and returns a turn token carrying `source` (`local_claude`,
  `local_codex`, `local_agy`) and the turn's id. The token is a member principal bound to that
  conversation and that turn; a local source on any other kind of token is malformed. It lives 5
  minutes and renews (`POST /v1/assertions/local/renew`) only while that turn is open, under 2 h
  old, its member still in the org, still allowed the agent, and still allowed the source.
- **Only the Mac app can start one.** The start also needs `X-Mandate-Local-Proof`, a hash of the
  session cookie's value. The cookie is `HttpOnly`, so no script in the page (an XSS included) can
  compute it; the Mac app's main process reads it from its own cookie store. Whoever holds the
  cookie's value already holds the session.
- **Dead with its turn.** `/mcp` refuses a local token unless its own turn is still open, so a
  token copied off the Mac reaches nothing after the turn's report
  (`POST /v1/conversations/{id}/turns/local`), after Stop, or once the Mac app stops renewing it (a
  turn not renewed for 6 minutes is abandoned, and settles at the chat's next start, message or
  Stop).
- **One brain at a time.** While a local turn is open the chat takes no typed message and no
  second local turn.
- **The gate is unchanged.** The local app reaches tools only through `/mcp`; assertion, Cedar,
  grants, consent, approvals and audit apply exactly as for eve. The chat's tool steps come from the
  gate's own audit, never from the Mac app's report.
- **Who may use one** is Cedar's `use_model`, proven in CI: only the member's own interactive turn,
  never a schedule, trigger, helper, agent thread or brokered ask, never a source the policy does
  not know, and never for a team bot whose team admins turned `local_ai_apps` off.
- **Guarded the same way.** The reported reply passes the output guard before it is stored; a
  blocked reply is withheld and audited by hash, as eve's is.
- **What leaves Mandate's guarded path.** Tool results, recalled memory and the agent's
  instructions (for a team bot, its team admins' too) go unguarded to the member's own AI app and
  its provider (Anthropic, OpenAI or Google, outside India), as they would to a model; only the
  final reply is guarded. Team bots allow it by default too (Shubham, 7 Dec 2026: the member's
  own app first, the gateway when it can't answer); a team admin turns `local_ai_apps` off for a
  team whose shared accounts must stay on the guarded path.
- **The Mac app holds a credential now.** This changes `desktop/`'s "holds no credentials" rule:
  its main process (never the page) may hold one local turn token for minutes. It never reads,
  stores or sends the AI app's own login: the AI app runs with its own sign-in, with Mandate's
  `/mcp` as its only tool server and its built-in shell, file and web tools off.
- **Telemetry** carries the source, outcome, model id and token counts only, never text.

## What a compromise of each part can do

- **eve:** stall or confuse conversations; request tools the core will refuse; post guarded text
  into a channel with a live thread. No credentials, no widened access.
- **A browser session:** act within the one task it was opened for, with whatever login that task
  had; recorded.
- **The web app:** show wrong information; cannot approve without the core verifying the approver.
- **The Mac app, or the member's local AI app:** act as that member's agent for the turn it holds,
  within what the gate allows that member, until the turn ends; post a reply into that member's
  own chat (guarded). No other member, conversation or agent.
- **Composio (or its project key):** act in every connected account of every tenant on this
  environment, within each account's OAuth scopes; it holds those tokens. It cannot widen what an
  agent may do in Mandate. Rotate the key in Secrets Manager and at Composio.
- **The core:** everything. It is small, Rust, reviewed, and its policy is proven.

## AI apps runtime (T3 Code)

The Mac app (`desktop/src/runtime/`) manages the AI coding apps on the person's Mac through T3
Code's runtime (pingdotgg/t3code, MIT).

- **What runs.** T3 Code's server, version 0.1.14, a self-contained executable started as
  `t3 serve --host 127.0.0.1 --port <free port> --no-browser` in its own home
  (`~/Library/Application Support/Mandate/ai-apps/`). It starts only when Mandate's page in the
  Mac app asks, restarts after a crash with a capped backoff (five tries, then it stays stopped
  until asked again), and is stopped when the app quits. It runs as the person, like the apps it
  manages.
- **Pinned.** The first start downloads the release archive from the project's GitHub release. The
  SHA-256 of the archive and of the unpacked executable are pinned in `install.ts`, from the
  release's `SHA256SUMS` and re-hashed when this version was pinned. A mismatch installs nothing.
  An installed copy is reused only while its marker matches the pinned hash; a changed file is
  hashed again. Apple silicon only: there is no Intel build to pin.
- **Loopback only.** It listens on 127.0.0.1 alone and opens no browser.
- **Telemetry off.** `DO_NOT_TRACK=1`, `T3CODE_TELEMETRY_ENABLED=false` and OpenTelemetry disabled.
- **Scopes held.** The app issues itself one runtime session through the runtime's own CLI:
  `orchestration:read` (read the apps and the catalog) and `providers:manage` (install, sign in or
  out, turn on or off, add or remove an app), for 12 hours, renewed before it ends. Never
  `terminal:operate`, `orchestration:operate`, `settings:write` or any shell or file scope; a test
  (`session.test.ts`) holds this. The token stays in the main process. It never reaches the page and
  is never logged, and the pairing token the runtime prints at start is redacted from its output.
- **The page's bridge.** `window.mandateAgents` exists only in Mandate's own top frame. The main
  process checks every call again: the sender must be the main frame of Mandate's origin, and every
  argument is checked for type, length and form. It opens only https pages in the default browser
  (a sign-in page). The page can ask the runtime to install an AI app or add one from the catalog,
  which downloads and later runs that app's code, so the Mac asks first in a native dialog the page
  can't answer; a cross-site scripting bug alone can't get code onto the Mac this way.
- **Chat turns don't go through it.** A turn runs on eve, or on the person's own AI app through
  `desktop/src/local/` as "Local AI apps" above describes. This runtime only manages the apps: it
  never starts a turn or a shell for Mandate and never sees a turn token. Why: the core's gate is
  the one place that checks policy, asks for approvals and records what agents do. The runtime has
  sessions, terminals and tools of its own, so a turn run through it would skip all three.
- **A compromise.** A compromised web app can, in the Mac app, only list, install, sign in, turn on
  or off, add from the catalog or remove the person's AI apps, as the person could themselves. A
  compromised runtime could do what any program the person runs can do on their Mac. That is why
  its hash is pinned and its scopes are kept to the two above.
