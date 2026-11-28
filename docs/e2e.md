# Local end-to-end runs

Linear: ORY-89. How to run the core and eve on one machine against the real Anthropic API, to see
the agent flows work with a real model. This is a developer tool: nothing here is deployed, and
every run costs money, so keep runs short.

## What is real and what is faked

Real: the core's web API, conversations, MCP gate and Cedar policies, the tools (memory, schedules,
`ask_member`, `members.find`, pending items), events (delivered in process, signed), the registry,
Postgres with the production grants (`core/sql/app_role.sql`, RLS forced), eve with its Postgres
workflow world, and the model.

Faked, by `core/examples/e2e_local.rs` (an example, so never in the release binary; it refuses to
start without `MANDATE_ENV=dev` and `MANDATE_E2E_LOCAL=1`):

- both Bedrock guardrails (output guard and injection screen) pass every text;
- AgentCore Memory is an in-process map (recall ignores the query);
- EventBridge Scheduler only logs; a firing is simulated with `e2e_local fire`;
- sign-in: `e2e_local session` mints a session cookie for a member (no WorkOS). The core rechecks
  a session with WorkOS after five minutes, so the cookie stops working then: mint a new one;
- no browser, web search, email, Slack or Twilio.

eve talks to Anthropic directly instead of the AI Gateway when `MANDATE_TEST_ANTHROPIC_API_KEY` is
set (`agents/agent/lib/model.ts`, `testModel`): `claude-sonnet-5-5` unless
`MANDATE_TEST_ANTHROPIC_MODEL` says otherwise, always at `https://api.anthropic.com/v1` whatever
`ANTHROPIC_BASE_URL` is. eve's start check (`agent/lib/env.ts`) refuses to start with the key set,
so a deployed eve can never use it. Never put the key in a file, a log or Linear.

## Setup

Postgres 16, Node 26, and two fresh databases (core and eve):

```sh
su postgres -c "createdb -O <user> e2e_core"; su postgres -c "createdb -O <user> e2e_eve"
su postgres -c "psql -c \"create role mandate_e2e login password '<pw>'\""
```

Keys go in a scratch directory outside the repository, never committed:

```sh
openssl genpkey -algorithm ed25519 -out $K/assertion.pem
openssl pkey -in $K/assertion.pem -pubout -out $K/assertion.pub.pem
openssl genpkey -algorithm ed25519 -out $K/events.pem
```

Environment (core and eve; `IP` is a non-loopback address of the machine, because the core's
private routes refuse a loopback peer, as in production where eve never runs on the core's host):

```sh
export MANDATE_ENV=dev MANDATE_E2E_LOCAL=1
export DATABASE_URL=postgres://mandate_e2e:<pw>@localhost:5432/e2e_core
export MANDATE_MIGRATION_DATABASE_URL=postgres://<user>:<pw>@localhost:5432/e2e_core
export MANDATE_POLICY_DIR=$PWD/policies MANDATE_BIND=$IP:8080
export MANDATE_ASSERTION_PRIVATE_KEY=$K/assertion.pem MANDATE_EVENT_SIGNING_KEY=$K/events.pem
export MANDATE_WEB_ORIGIN=http://localhost:5173 MANDATE_EVE_URL=http://$IP:3000
# eve
export WORKFLOW_POSTGRES_URL=postgres://<user>:<pw>@localhost:5432/e2e_eve
export MANDATE_ASSERTION_PUBLIC_KEY=$K/assertion.pub.pem MANDATE_CORE_MCP_URL=http://$IP:8080/mcp
export EVE_TELEMETRY_DISABLED=1 PORT=3000
# Optional, production-like with channels on: eve reports to the registry and renews turn tokens.
export MANDATE_CORE_PRIVATE_URL=http://$IP:8080 MANDATE_CHANNEL_PROXY_KEY=<43+ random chars>
# MANDATE_TEST_ANTHROPIC_API_KEY must already be in the environment.
```

Migrate, grant, seed a tenant, then start both:

```sh
cargo run --bin mandate -- migrate
psql "$MANDATE_MIGRATION_DATABASE_URL" --single-transaction -v role=mandate_e2e -f core/sql/app_role.sql
psql "$MANDATE_MIGRATION_DATABASE_URL" <<'SQL'
insert into tenants (id, workos_org_id) values ('t-e2e', 'org_e2e');
insert into members (tenant_id, id, name, email, is_admin) values
  ('t-e2e', 'ann', 'Ann', 'ann@example.com', true), ('t-e2e', 'bob', 'Bob', 'bob@example.com', false);
insert into agents (tenant_id, id, kind, owner_member, name) values
  ('t-e2e', 'ann-op', 'personal', 'ann', 'Ann''s agent'), ('t-e2e', 'bob-op', 'personal', 'bob', 'Bob''s agent');
SQL
cargo run --example e2e_local -- serve
(cd agents && node node_modules/@workflow/world-postgres/bin/setup.js && npx eve build && npx eve start)
```

## Driving it

Every web API call sends `x-mandate: 1`, `Origin: $MANDATE_WEB_ORIGIN` and the member's cookie:

```sh
C=$(cargo run -q --example e2e_local -- session --tenant t-e2e --member ann)
api() { curl -s -X "$1" -H 'x-mandate: 1' -H "Origin: $MANDATE_WEB_ORIGIN" \
  -H "Cookie: mandate_session=$C" -H 'content-type: application/json' "http://$IP:8080$2" ${3:+--data "$3"}; }
for s in tools.memory tools.schedules tools.ask_member; do api PUT /v1/settings/org/$s '{"value":"on"}'; done
api POST /v1/conversations '{"message":"..."}'          # then GET /v1/conversations/<id>/events
api POST /v1/approvals/<id>/approve '{}'                 # or /deny
```

The flows worth covering, cheapest first: a plain turn; a tool that runs (`memory.save` then
`memory.recall`); a tool that asks (`memory.forget`, `schedule.create`), approved and denied; an
approval decided after the turn token's five minutes; `ask_member` answered by the other member
(`GET /v1/requests?box=inbox`, `POST /v1/requests/<id>/answer {"text": ...}`); and a scheduled run
(insert a `schedules` row with `run_at` a few minutes ahead and `run_mode` `read_only`, then
`e2e_local fire --tenant t-e2e --schedule <id>`).

Run the approval-after-five-minutes and scheduled-run flows both with and without
`MANDATE_CORE_PRIVATE_URL`/`MANDATE_CHANNEL_PROXY_KEY` on eve: without them eve has no registry,
so it cannot renew a turn token and a run's turn never settles.

Sonnet 5.5 rejects non-default `temperature`/`top_p`/`top_k`, a forced `tool_choice` and disabled
thinking; eve sends none of them (`agents/test/model.test.ts` checks the request).
