# Security model

## Trust boundaries

| Zone | Trusted with | Never trusted with |
| --- | --- | --- |
| Rust core | Policy decisions, grants, credential requests, audit | Input from anyone, including eve |
| eve (agent brain) | Running a conversation | Credentials, access decisions, tenant selection |
| Models | Text in, text out | Anything they say about permissions |
| Browser sessions | Acting on a page for one task | Long-lived credentials |
| Web app | Showing what the core returns | Any decision |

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
   posted or sent.
9. **Policy changes are proven.** Cedar SymCC checks every change to policies in CI; a change that
   widens access needs explicit approval from the policy's owner.
10. **Outbound HTTP** from the core only to allowlisted hosts, with resolved addresses checked
    against private and metadata ranges.
11. **Dependencies** carry permissive licences and pass `cargo deny`; secrets never appear in code,
    tests, logs, commits or PR text.

## Sign-in rate limits

- Code and password checks share one 5-per-minute bucket per email, so anyone can use up a
  victim's minute, which also blocks their verify-email and invite-accept. That is an accepted
  trade-off: it bounds guessing whatever token, step or IP the guesser uses.
- The per-IP limit keys on `CF-Connecting-IP` (`MANDATE_TRUST_CF_IP=1`), set by Cloudflare and
  passed in by the tunnel's sidecar on localhost. The core honours it only from a loopback peer:
  eve also reaches the core's port (for `/mcp`), but from its own address, so a header it sends is
  ignored and eve is limited by that address.
- A leftover sign-up row (a sign-up nobody confirmed) blocks that email's password sign-ins until
  a password reset clears it. A sign-up for an email that already has an account blocks its
  password sign-in for one WorkOS round trip; the 5-per-minute limit caps how often.

## Session membership

- A session re-checks the member's WorkOS membership and role at most every 5 minutes; a membership
  that is gone or inactive ends the session. Admin rights can lag a WorkOS change by that window.
- If WorkOS can't be reached, the stored membership is used for up to 1 hour after the last good
  check, then requests answer 503 until WorkOS answers again. So stale admin rights last at most 1 hour.
- The org picker comes before sign-in finishes, so it shows no tenant data (no people or agent counts).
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
  30 send or resend attempts per clock hour. The invite token and accept link never leave WorkOS
  and the invitation email path: no response, event, log or span carries them. WorkOS's own
  invitation email must stay switched off in its dashboard (it is, since 2026-11-29); the invitation
  email comes from Mandate's email path (ORY-60), so no one gets two.

## Removal

- A member leaves one way, whatever noticed it (a directory event, a WorkOS membership event in the
  60-second sync, or the session re-check), in one transaction: grants to them and to their personal agent, their unspent
  approvals (asked for or given), their team rows and sessions go, their personal agent is disabled,
  and `member.removed.v1` is published. Removal needs WorkOS's current answer for that user in that
  org: an old event for someone active again, or an outage, removes no one.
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

- **What leaves:** spans (route pattern, method, status, tenant id, trace id, timings), warn and
  error logs, product events, errors (`$exception`: type, file and line or stack frames, trace id,
  never the message), model calls (`$ai_generation`: model, provider, token counts, latency,
  outcome, tenant, agent and member ids), and in the browser page views by route pattern,
  exceptions and Web Vitals. All of it goes to PostHog (EU). Info logs stay in CloudWatch.
- **What never leaves:** emails, names, message text, prompts, model inputs and outputs, tool
  arguments, codes, tokens, raw URLs and IP addresses. The core builds every PostHog property field
  by field from typed ids and enums; spans are named by route pattern, never the raw path; the
  web app's `/ingest` proxy forwards no cookies or client IP.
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
  never as the parent; only eve's calls to `/mcp` over the private network may parent a span. The
  core keeps every span and the collector samples, so no caller decides what is sampled.
- **AI Gateway metadata** (`cf-aig-metadata`) carries ids only: tenant, agent, conversation, trace.

## Email (ORY-81)

- **Who gets it:** "approval waiting" goes to exactly the members who may decide the approval, by
  the same rule (`decider!` in `api/approvals.rs`) the approve and deny endpoints enforce; a test
  checks one against the other. Never another organization's members, never for a disabled agent or
  a decided or expired approval.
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

## What a compromise of each part can do

- **eve:** stall or confuse conversations; request tools the core will refuse. No credentials, no
  widened access.
- **A browser session:** act within the one task it was opened for, with whatever login that task
  had; recorded.
- **The web app:** show wrong information; cannot approve without the core verifying the approver.
- **The core:** everything. It is small, Rust, reviewed, and its policy is proven.
