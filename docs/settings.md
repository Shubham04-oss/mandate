# Settings

Every setting Mandate has, in one place. The settings UI is built from this page. Started
2026-11-28 with the settings [the channel contract](channels.md) introduces (ORY-89).

## Rules

- **Typed in the core.** Each setting is a variant of one Rust enum in `core/src/settings.rs`, with
  its scope, value type, allowed values and default. An unknown name or value is refused (422). A
  test keeps this page's tables and that enum equal, as the events catalog does.
- **Stored only when changed.** A setting nobody changed has its default and no row. Clearing one
  deletes its row, so it falls back to the next scope up (space to org) or to the default.
- **Read where it is enforced,** in the transaction that uses it, never cached across requests.
- **A change publishes its event in the same transaction**: `setting.changed.v1` (`by`, `setting`,
  and the optional `space` or `kind` it applies to), unless the table names another event. Values
  never go in the event.
- **Defaults are the safe choice** when a setting could widen what is seen or done.
- **Scopes:** org (the tenant), agent, space (a channel place, see channels.md §4), member.

Storage (stream A, migration `0028_channels.sql`):

```sql
-- Settings someone changed; a missing row means the default.
create table settings (
  tenant_id text not null,
  scope text not null check (scope in ('org', 'agent', 'space', 'member')),
  -- '' for org; otherwise the agent, space or member id.
  scope_id text not null,
  name text not null,
  value jsonb not null,
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, scope, scope_id, name)
);
-- RLS forced, tenant_isolation policy as every tenant table.
-- Grants: select, insert, delete; update (value, updated_by, updated_at).
```

API (stream A): `GET /v1/settings?scope=<scope>&id=<id>` returns the effective value of each
setting in that scope and where it came from (`default`, `org`, `space`, `member`):
`{ "settings": [{ "name", "kind"?, "value", "source" }] }`. `PUT /v1/settings/<scope>/<name>` with
`{ "id"?, "value" }` and `DELETE` with `?id=` (back to the next scope up, or the default), both
with the web API's session and CSRF checks. `id` is the space for `space`, the caller (or absent)
for `member`, and the kind (`slack`, `whatsapp`, `sms`) for a per-kind org setting
(`channels.streaming`), which is stored with that kind as its `scope_id`; other org settings take
no `id`. Org and space settings are changed by org admins only (403 otherwise); an unknown name or
value, or a scope the setting does not have, is 422. Settings with their own routes
(installations, linked identities) are changed there, not here.

## Channels

| Setting | Scope | Type and values | Default | Who may change | Enforced in | Event on change |
| --- | --- | --- | --- | --- | --- | --- |
| `channels.enabled` | org, per kind | one installation per kind (`slack`, `whatsapp`, `sms`): on or off | off | org admins (`/v1/channels/slack/install`, `/v1/channels/{kind}/enable`, `DELETE /v1/channels/installations/{id}`) | `channels::gateway` (inbound refused), `channels::proxy` (outbound refused), `channels::notify` (no cards) | `channel.installed.v1`, `channel.removed.v1` |
| `channels.agent` | org, per installation | an agent id of a team bot in this org, or none | none: each member's personal operator | org admins (`PUT /v1/channels/installations/{id}/agent`) | `channels::gateway` (which agent a new thread binds to) | `channel.updated.v1` |
| `channels.streaming` | org, per kind | `on`, `off` | `slack`: `on`; `whatsapp`, `sms`: `off` (the provider cannot stream) | org admins | `channels::proxy`: when `off`, stream pieces are held and the guarded final text is posted once | `setting.changed.v1` (`channel_streaming`, `kind`) |
| `member.linked_identities` | member, per kind | at most one linked account per kind | none | the member (`/v1/channels/.../link`, `DELETE /v1/channels/identities/{kind}`); removed by the core when the member leaves the org | `channels::gateway` (sender to member), `channels::notify` (where cards go) | `channel_identity.linked.v1`, `channel_identity.unlinked.v1` |

## Conversations and multiplayer

| Setting | Scope | Type and values | Default | Who may change | Enforced in | Event on change |
| --- | --- | --- | --- | --- | --- | --- |
| `threads.multiplayer` | org, overridable per space | `join`: another linked member's message in a thread runs as their own turn in the same session; `starter_only`: only the person who started the thread is forwarded, others get a note | `join` | org admins (org and space) | `channels::gateway` (which senders in a bound thread are forwarded) | `setting.changed.v1` (`thread_multiplayer`, optional `space`) |
| `spaces.guest_tool_calls` | org, overridable per space | `ask`: a guest speaker's tool calls wait for the agent's deciders; `refuse`: they are refused | `ask` (owner to confirm, channels.md §19) | org admins (org and space) | `gate` (Cedar context `guest`, and `guest_refused` when `refuse`) | `setting.changed.v1` (`guest_tool_calls`, optional `space`) |

A guest speaker is a member of the org who may not use the thread's agent (channels.md §4). Members
who may use the agent (its owner; any member of a team bot's team) are not affected by either
setting's tool rule.

## Approvals

| Setting | Scope | Type and values | Default | Who may change | Enforced in | Event on change |
| --- | --- | --- | --- | --- | --- | --- |
| `approvals.channels` | member | an ordered list of `slack`, `whatsapp`, `sms`, `email`; only linked channels count; the web inbox is always on | every linked channel, in the order linked, then `email` | the member | `channels::notify` (`approval-notify`), `events::email` | `setting.changed.v1` (`approval_channels`) |
| `approvals.thread_cards` | org, overridable per space | `off`: no card in the asking thread; `status`: a neutral status card (who asked, waiting, no tool and no arguments) | `status` | org admins (org and space) | `channels::notify` (`approval-notify`, `card-update`) | `setting.changed.v1` (`thread_approval_cards`, optional `space`) |

`approvals.channels` order: in v1 every listed channel gets its card at once; the order is how the
cards and the web settings list them, and is kept for escalation later (first channel now, the
next if undecided after a while), which is not built. A decider whose list is empty still has the
web inbox. In a direct space that is the decider's own DM, the thread card is that decider's card,
with buttons, whatever `approvals.thread_cards` says.

## Agent tools

The settings of [the agent tools contract](tools.md) (ORY-89, agent tools phase). They are typed
in `settings::Name` and changed through `/v1/settings`; what enforces each lands with its stream
(T1 to T3, tools.md section 15). Agent scope takes `id` = the agent.

| Setting | Scope | Type and values | Default | Who may change | Enforced in | Event on change |
| --- | --- | --- | --- | --- | --- | --- |
| `tools.web_search` | org | `on`, `off` | `on`; the settings page shows the notice "Search queries are processed outside India" next to it | org admins | `gate` (the built-in grant of `web.search`, tools.md 2.1) | `setting.changed.v1` (`web_search`) |
| `tools.memory` | org | `on`, `off` | `on` | org admins | `gate` (the built-in grant of `memory.recall`, `memory.save`, `memory.forget`) | `setting.changed.v1` (`memory`) |
| `memory.spaces` | org, overridable per space | `on`: a shared space has its own memory; `off`: only member memory | `on` | org admins (org and space) | `tools::memory` (space-scope save, recall and forget refused `space_memory_off`) | `setting.changed.v1` (`space_memory`, optional `space`) |
| `memory.learning` | org, overridable per member | `on`: after a web conversation goes quiet the core learns from it into the member's memory, and recalls their memory at the start of each web turn; `off`: neither | `on` | org admins (org), the member (member) | `tools::learn` (no learning pass) and `api::conversations` (no recall at turn start); the org's `off`, or `tools.memory` off, wins over a member's `on` (ORY-230) | `setting.changed.v1` (`memory_learning`) |
| `tools.ask_member` | org | `on`, `off` | `on` | org admins | `gate` (the built-in grant of `ask_member`, `member_request.answer`, `pending.*`, `directory.*`) | `setting.changed.v1` (`ask_member`) |
| `ask_member.accept` | member | `on`: colleagues' agents may ask you; `off`: their asks are refused | `on` | the member | `tools::ask_member` (refused `not_accepting`) | `setting.changed.v1` (`ask_member_accept`) |
| `tools.schedules` | org | `on`, `off` | `on` | org admins | `gate` (the built-in grant of `schedule.*`, and every scheduled run's calls); `schedules::fire` (no run starts while off) | `setting.changed.v1` (`schedules`) |
| `schedules.creation` | org, overridable per agent | `ask`: `schedule.create` waits for a decider of the agent; `run`: it runs (a standing built-in grant) | `ask` | org admins (org and agent) | `gate` (the `standing` of `schedule.create`'s built-in grant) | `setting.changed.v1` (`schedule_creation`, optional `agent`) |
| `schedules.run_mode` | org, overridable per agent | a ceiling: `read_only`, `writes_ask`, `read_write` | `writes_ask` | org admins (org and agent) | `gate` (Cedar `run_mode` = the strictest of the schedule's own mode, the agent's value and the org's value) | `setting.changed.v1` (`schedule_run_mode`, optional `agent`) |
| `tools.composio_skills` | org | `on`, `off` | `on` | org admins | `gate` (the built-in grant of `skills.find`, tools.md 18.9) | `setting.changed.v1` (`composio_skills`) |
| `tools.code` | org | `on`, `off` | `off`: a sandbox session costs while it runs, so an org turns it on | org admins | `gate` (the built-in grant of `code.run`, tools.md 20) | `setting.changed.v1` (`code`) |
| `agents.helpers_max` | org | a whole number, 0 to 10; 0 turns helpers off | `3` | org admins | `gate` (the built-in grant of `helpers.*`); `helpers.create` (helpers running at once for one conversation, tools.md 19) | `setting.changed.v1` (`helpers_max`) |
| `tools.agent_threads` | org | `on`, `off` | `off` | org admins | `gate` (the built-in grant of `agents.*`, tools.md 21); `schedules::live_run` (an answering side's turns stop while off) | `setting.changed.v1` (`agent_threads`) |

`schedules.run_mode` is a ceiling at both scopes: an agent value narrows the org's and never widens
it (unlike other settings, where the most specific value wins). The modes, strictest first:
`read_only` (reads only; anything else refused), `writes_ask` (anything but a read asks the
agent's deciders), `read_write` (as a member's turn: writes run under a standing grant, External
and Delete always ask).

**Per schedule** (the schedule row, changed through `/v1/schedules/{id}`, tools.md section 7, not
`/v1/settings`):

- **Run mode** (`read_only`, `writes_ask`, `read_write`; default `read_only`): set in
  `schedule.create`'s arguments, which its approval shows; lowered, never raised, by its creator, a
  decider of the agent or an org admin. Enforced at the `gate`; a change publishes
  `schedule.updated.v1`.
- **State** (`active`, `paused`): paused or resumed by the same people; removing it is
  `schedule.removed.v1`. Enforced by `schedules::fire` and the `gate`.

`approvals.channels` also chooses where member-request cards go (`member-request-notify`). Agent
scope is changed by org admins only in v1.
