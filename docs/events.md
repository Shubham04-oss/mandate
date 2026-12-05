# Events

Mandate is built on events (ORY-70). A request changes state and records what happened; everything
that follows (email, analytics, resuming agents, later Slack and notifications) reacts to the event
in its own subscriber, with its own queue, retries and dead-letter queue.

```
request ─► core: state change + events::publish(tx) ─► outbox (same transaction)
                                                       └─► publisher: sign, PutEvents
                                                           (group = tenant + order key, dedupe = event id)
                                                           └─► EventBridge v2 bus (7-day retention)
                                                               ├─► agent-resume  SQS FIFO + DLQ
                                                               ├─► posthog       SQS FIFO + DLQ
                                                               └─► email         SQS FIFO + DLQ (email_enabled)
```

## Rules

1. **State change and event in one transaction**, always through `events::publish(tx, …)`. Never
   call another feature directly after a state change.
2. **Security consequences stay in the transaction**, never in a subscriber: revoking access,
   consuming an approval, the audit row and policy decisions are synchronous and fail closed.
3. **One subscriber per concern**, each with its own SQS FIFO queue and dead-letter queue, so one
   failing feature never blocks another.
4. **Handlers are idempotent.** The consumer kit (`core/src/events/consume.rs`) dedupes through
   `events_inbox` in the handler's own transaction; a side effect outside the database (email,
   PostHog) uses the event id as its key. A consumer that only calls out (`batch_consumer`, so far
   `posthog`) holds no transaction across the call (ORY-276): the kit claims the received batch in
   the inbox and commits, hands it to the handler in one call, then marks it done, or on failure
   releases the claims so the redelivery takes them again. Database writes stay exactly once; the
   outside call is at least once, keyed by event id. A claim lapses after 5 minutes, so one left
   by a crashed attempt is taken again; a delivery that meets a live claim is retried, not acked.
   Such a consumer's failed messages are retried after later ones were acked, so it must not need
   order.
5. **The contract only grows.** Types are `<entity>.<verb>.v<N>`. `data` carries ids and enum
   values only, never text, addresses, arguments or tokens. A change may add event types, optional
   fields and enum values; removing or retyping a field, or making one required, is a new version.
   CI enforces this: `events::contract` compares `schema/events/v1.json` with the one on `main`.
6. **Order per order key only** (ORY-277). The FIFO group is the tenant, narrowed by each type's
   order key: `<tenant>:<key>:<id>`, or the tenant alone. One failing message then holds back only
   its own group (until it reaches the dead-letter queue: its receive limit times its visibility timeout, from about 5 minutes to an hour; see `receive_limits` in `events.tf`), not its
   whole organization, and the consumer kit goes on with other groups' messages of the same batch.
   A handler must not assume order across groups: across tenants, nor across two conversations,
   approvals or requests of one tenant. Within a group the order is the outbox's insert order
   (`seq`), not commit order: two transactions can commit in the other order. The key is
   `Event::order_key` (exhaustive, so a new type must choose), derived by the publisher from the
   signed `data` at send time; the envelope and its signature do not change, and data it can't
   decode keeps the tenant group. A key is narrowed only where no consumer of the type needs
   order across entities; this table is checked against the code by a test.

   | Key | Types |
   | --- | --- |
   | `approval` | `approval.*` |
   | `conversation` | `conversation.*`, `document.recorded.v1`, `today.prep_linked.v1` |
   | `installation` | `channel.*` |
   | `trigger` | `tool_trigger.*` (a trigger's runs start in the order they fired) |
   | `item` | `inbox_item.*` |
   | `schedule` | `schedule.*` (its firings too) |
   | `request` | `member_request.*` |
   | `task` | `tool_task.*` |
   | `thread` | `agent_thread.*`, `agent_message.*` |
   | tenant | every other type. `member.*` and `memory.removed.v1` (`memory-purge` takes both, and a member's removal spans their records); `memory.learn_requested.v1` (a learning pass merges across its member's records, so two passes must not run at once); `grant.*`, `standing_suggestion.*`, `tool_app.*`, `tool_connection.*`, `team.*`, `agent.*`, `setting.changed.v1` (sequences that span entities); the rest name no single entity (`tool.called.v1`, `notification.sent.v1`…) |

   Follow-up: `posthog` needs no order at all (each event carries its `timestamp`), so a standard
   queue would let nothing hold it back; that recreates the queue, so it is left for later.
7. **Every subscriber is observable:** an alarm when its dead-letter queue holds anything, and one
   when its oldest message is older than 15 minutes (a consumer that is stuck, not only failing).
   Two more watch the whole pipeline from the core's log (ORY-272): `events-untrusted` fires on any
   event a consumer quarantines as unsigned, forged, from an unknown key or the wrong source, or
   undecodable, and `events-stale` on more than 5 stale ones in an hour; `outbox-lag` fires when
   an event has waited in the outbox over 5 minutes, 5 minutes running (a stalled publisher).

**One trace.** `events::publish` stores the current span's W3C `traceparent` with the event (ORY-117);
the publisher signs it into the envelope, and the consumer kit runs each handler in a span named
`<consumer> <type>` whose parent it is, so a request, its events and their subscribers form one
trace. It holds ids only and is covered by the signature. An envelope without one (published
outside a trace, or from before it existed) verifies as before and starts a new trace.

The JSON Schema of every type is `schema/events/v1.json` (generated from `core/src/events/mod.rs`
with `MANDATE_WRITE_SCHEMA=1`; a test keeps it current).

## Catalog

Every type the core publishes. A test fails if one is missing here or listed here but gone.

| Type | `data` | Published by | Subscribers |
| --- | --- | --- | --- |
| `approval.requested.v1` | `approval`, `agent`, + optional `tool` | `store::request_approval`, for a new approval only | `posthog`, `email`, `approval-notify` |
| `approval.decided.v1` | `approval`, `decision`, `by`, + optional `via` | `api::approvals::decide_approval` | `agent-resume`, `card-update`, `posthog` |
| `approval.expired.v1` | `approval` | the expiry sweep (`api::approvals`) | `agent-resume`, `card-update`, `posthog` |
| `conversation.started.v1` | `conversation`, + optional `channel`, `handoff_from` | `api::conversations` (start, web handoff), `channels::registry` (report) | `posthog` |
| `conversation.session_replaced.v1` | `conversation` | `channels::registry` | `posthog` |
| `conversation.joined.v1` | `conversation`, `member` | `channels::registry` (turn report) | `posthog` |
| `conversation.turn_completed.v1` | `conversation`, `source`, `outcome`, + optional `member` | `api::conversations` (eve's turn settled), `api::conversations::local` (a local AI app's turn report, ORY-304) | `posthog` |
| `conversation.finished.v1` | `conversation` | `api::conversations` (finish) | `posthog` |
| `conversation.changed.v1` | `conversation`, `change`, + optional `by` | `api::conversations` (rename, pin, archive; the agent's title) | `posthog` |
| `conversation.shared.v1` | `conversation`, `team`, `by` | `api::conversation_shares` (the owner shares a chat into a team) | `posthog` |
| `conversation.unshared.v1` | `conversation`, `team`, `by` | `api::conversation_shares` (the owner or a team admin unshares it) | `posthog` |
| `conversation.admin_accessed.v1` | `conversation`, `access`, `by`, `owner` | `api::admin_access` (an org owner or admin opens a member's chat read-only) | `posthog` |
| `grant.created.v1` | `grant` | `api::grants` (create) | `posthog` |
| `grant.revoked.v1` | `grant` | `api::grants` (revoke) | `posthog` |
| `standing_suggestion.created.v1` | `suggestion`, `approval`, `agent`, `by` | `api::standing` (a decider of the approval asks for a standing grant; it grants nothing), with its audit row | `posthog` maps it; not routed to it yet |
| `standing_suggestion.confirmed.v1` | `suggestion`, `grant`, `by` | `api::standing` (an org admin confirms; the grant and its `grant.created.v1` in the same transaction), with its audit row | `posthog` maps it; not routed to it yet |
| `standing_suggestion.declined.v1` | `suggestion`, `by` | `api::standing` (an org admin declines), with its audit row | `posthog` maps it; not routed to it yet |
| `tool_app.enabled.v1` | `app`, `mode`, `actor` | `api::tools` (enable) | `posthog` |
| `tool_app.updated.v1` | `app`, `actor` | `api::tools` (mode, preset, allow list) | `posthog` |
| `tool_app.disabled.v1` | `app`, `actor` | `api::tools` (disable) | `posthog` |
| `tool_connection.created.v1` | `connection`, `app`, `member` | `api::tools` (confirm) | `posthog` |
| `tool_connection.removed.v1` | `connection`, `app`, `member` | `api::tools` (disconnect, disable, mode change) | `posthog` |
| `tool_trigger.created.v1` | `trigger`, `app` | `api::triggers` (create) | `posthog` |
| `tool_trigger.removed.v1` | `trigger`, `app` | `api::triggers` (remove, unticked type), `api::tools` (disconnect, disable, mode change) | `posthog` |
| `tool_trigger.fired.v1` | `trigger`, `run` | `composio::triggers` (the webhook, for a started run only) | `posthog`, `trigger-run` |
| `tool.called.v1` | `tool`, `effect`, `outcome`, `agent`, `principal`, + optional `member`, `refusal`, `approval` | `gate`, once per call, with its audit row (`ran`, `asked` or `refused`) | `posthog` |
| `tool.failed.v1` | `tool`, `agent`, `principal`, `reason`, + optional `member`, `approval` | the `/mcp` call path (`mcp.rs`), after a `ran` that did not succeed at the tool | `posthog` |
| `member.created.v1` | `member`, `actor` | directory sync (`identity`), sign-up and first sign-in (`api::auth`) | `posthog` |
| `member.updated.v1` | `member`, `actor` | directory sync | `posthog` |
| `member.removed.v1` | `member`, `actor` | directory sync, WorkOS membership sync, session re-check | `memory-purge`, `posthog` |
| `member.role_changed.v1` | `member`, `role`, `actor` | sign-in, session re-check, role change | `posthog` |
| `organization.created.v1` | `actor` | directory sync, sign-up | `posthog` |
| `member.signed_up.v1` | `member`, `method` | sign-up and first sign-in (`api::auth`) | `posthog` |
| `member.signed_in.v1` | `member`, `method` | every new session (`api::auth`) | `posthog` |
| `organization.chosen.v1` | `member` | the organization picker (`api::auth`) | `posthog` |
| `setting.changed.v1` | `by`, `setting`, + optional `space`, `kind`, `agent` | turning two-step on (`api::auth`); `settings` (`PUT`, `DELETE /v1/settings/...`) | `posthog` |
| `email.sent.v1` | `member`, `template`, `cause` | the `email` subscriber (and `member-request-notify` through it, `template` `member_request` or `member_request_held`), once SES accepts an email (`cause` is the event that asked for it) | `posthog` |
| `email.bounced.v1` | `member`, `template` | the SES feedback reader, on a permanent bounce | `posthog` |
| `email.complained.v1` | `member`, `template` | the SES feedback reader, on a complaint | `posthog` |
| `invite.sent.v1` | `invitation`, `role`, `actor` | `api::invites` (send), once WorkOS has the invitation | `posthog` |
| `invite.resent.v1` | `invitation`, `actor` | `api::invites` (resend) | `posthog` |
| `invite.revoked.v1` | `invitation`, `actor` | `api::invites` (revoke) | `posthog` |
| `directory.pick_confirmed.v1` | `asker`, `target_kind`, `target` | `directory::choose` (an asker said who a mention means) | `posthog` |
| `agent.renamed.v1` | `agent`, `actor` | `api::agents` (rename), with its audit row; never the name | `posthog` maps it; not routed to it until ORY-190 |
| `agent.created.v1` | `agent`, `team`, `actor` | `api::team_agents` (create a team bot, with no grants), with its audit row | `posthog` maps it; not routed to it until ORY-190 |
| `agent.updated.v1` | `agent`, `change` (`renamed`, `described`, `resumed`, `avatar`), `actor` | `api::team_agents` (one per change), and `api::agents` for `avatar` (ORY-234), each with its audit row; never the name, description or character | `posthog` maps it; not routed to it until ORY-190 |
| `agent.disabled.v1` | `agent`, `reason` (`paused`, `removed`), `actor` | `api::team_agents` (pause; remove, with its grants and unspent approvals), with its audit row | `posthog` maps it; not routed to it until ORY-190 |
| `agent.state_changed.v1` | `agent`, `state` (`idle`, `working`, `waiting`) | `agent_state::settle`, in the transaction that moves one of the agent's chats (start, turn, wait, end), once per change; never the task or its title (ORY-241). A team bot's pause is `agent.disabled.v1` | `posthog` maps it; not routed to it until ORY-190 |
| `team.created.v1` | `team`, `source`, `actor` | `teams` (`api::teams` create; the directory sync, on a new group) | `posthog` |
| `team.updated.v1` | `team`, `actor`, + optional `member` | `teams`: renamed or approvals rule changed; `api::team_memory`: instructions changed; with `member`, that member's team role or approver flag | `posthog` |
| `team.deleted.v1` | `team`, `actor` | `teams` (`api::teams` delete; the directory sync, on a deleted group) | `posthog` |
| `team.member_added.v1` | `team`, `member`, `actor` | `teams` (`api::teams`; the directory sync) | `posthog` |
| `team.member_removed.v1` | `team`, `member`, `actor` | `teams` (`api::teams`; the directory sync) | `posthog` |
| `team.digest_ready.v1` | `digest`, `team` | `team_digest` (the daily run, one per team with anything to count for the previous UTC day) | `posthog` maps it; not routed to it yet |
| `channel.installed.v1` | `installation`, `kind`, `by` | `channels::identity` (install callback, enable) | `posthog` |
| `channel.updated.v1` | `installation`, `kind`, `by` | `channels::identity` (set agent) | `posthog` |
| `channel.removed.v1` | `installation`, `kind`, `actor` | `channels::identity` (admin), `channels::gateway` (Slack lifecycle) | `channel-cleanup`, `posthog` |
| `channel_identity.linked.v1` | `member`, `kind` | `channels::identity` (link callback, verify) | `posthog` |
| `channel_identity.unlinked.v1` | `member`, `kind`, `actor` | `channels::identity` (unlink; member removal in directory sync) | `posthog` |
| `notification.sent.v1` | `kind`, `cause`, + optional `member`, `approval` | `channels::notify` and `pending::notify` (member-request cards, no `approval`), once the provider accepts a card or its edit (`cause` is the event that asked; no `member` is a thread card) | `posthog` |
| `message.withheld.v1` | `agent`, `kind`, `reason`, + optional `member`, `conversation` | `channels::proxy`; `api::conversations` (relay) | `posthog` |
| `document.recorded.v1` | `document`, `agent`, `member`, `conversation` | `documents` (a page `web.read_page` or `web.session.read` returned) | `posthog` |
| `today.prep_linked.v1` | `prep`, `agent`, `member`, `conversation` | `today_preps` (`today.prepare` linked a chat to a member's meeting, ORY-242) | `posthog` |
| `inbox_item.added.v1` | `item`, `app`, `agent`, `member` | `home_inbox_items` (`inbox.add` filed a message into a member's Home inbox, ORY-243) | `posthog` |
| `inbox_item.updated.v1` | `item`, `app`, `agent`, `member` | `home_inbox_items` (`inbox.add` filed the same message again) | `posthog` |
| `inbox_item.done.v1` | `item`, `app`, `member` | `home_inbox_items` (`POST /v1/home/inbox/{id}/done`) | `posthog` |
| `inbox_item.handed.v1` | `item`, `app`, `agent`, `member`, `conversation` | `home_inbox_items`, `conversations` (`POST /v1/home/inbox/{id}/hand`) | `agent-resume` (starts the chat), `posthog` |
| `memory.written.v1` | `record`, `scope`, `agent`, + optional `member`, `space` | `tools::memory` (save), `tools::learn` (an `add`, `merge` or `supersede`) | `posthog` |
| `memory.removed.v1` | `record`, `actor` | `tools::memory` (forget), `api::memory` (delete), `api::team_memory` (forget), `teams::delete` (its team's entries), `pending::sweep` (a record a learning pass hid 30 days ago; actor `system`) | `memory-purge`, `posthog` |
| `memory.team_added.v1` | `record`, `team`, `actor`, + optional `from` | `api::team_memory` (add, save to team) | `posthog` |
| `memory.learn_requested.v1` | `pass`, `conversation` | `tools::learn` (the sweep, once a web conversation is quiet, ORY-230) | `memory-learn`; `posthog` maps it, not routed to it yet |
| `memory.learned.v1` | `record`, `pass` | `tools::learn` (an `add`) | `posthog` maps it; not routed to it yet |
| `memory.merged.v1` | `record`, `from`, `pass` (one per merged record; `from` is hidden, not forgotten) | `tools::learn` (a `merge`) | `posthog` maps it; not routed to it yet |
| `memory.superseded.v1` | `record`, `from`, `pass` (`from` is hidden, not forgotten) | `tools::learn` (a `supersede`) | `posthog` maps it; not routed to it yet |
| `memory.retired.v1` | `record`, `pass` (hidden, not forgotten) | `tools::learn` (a `retire`) | `posthog` maps it; not routed to it yet |
| `memory.restored.v1` | `record`, `actor` | `api::memory` (restore), `tools::memory` (a save of a hidden record's text) | `posthog` maps it; not routed to it yet |
| `schedule.created.v1` | `schedule`, `agent`, `by`, `run_mode`, `target` | `tools::schedule` (create) | `schedule-sync`, `posthog` |
| `schedule.updated.v1` | `schedule`, `by`, + optional `state`, `run_mode` | `api::schedules` (patch) | `schedule-sync`, `posthog` |
| `schedule.removed.v1` | `schedule`, `actor` | `tools::schedule` (cancel), `api::schedules` (delete), directory sync (creator removed) | `schedule-sync`, `posthog` |
| `schedule.fired.v1` | `schedule`, `run` | `schedules::fire` (the fire reader) | `schedule-run`, `posthog` |
| `member_request.created.v1` | `request`, `agent`, `from`, `to`, `hop` | `tools::ask_member` | `member-request-notify`, `posthog` |
| `member_request.delegated.v1` | `request`, `by` | `api::requests` (delegate) | `member-request-notify`, `posthog` |
| `member_request.answered.v1` | `request`, `by`, `via`, `audience`, `path` (`auto`, `send`, `edit`, `self`; absent before ORY-212) | `api::requests` (answer), `tools::ask_member` (`member_request.answer`, when its draft used nothing private) | `agent-resume`, `member-request-notify`, `posthog` |
| `member_request.held.v1` | `request`, `by` | `tools::ask_member` (`member_request.answer`, when its draft used something private or unknown; ORY-212) | `member-request-notify`, `posthog` |
| `member_request.declined.v1` | `request`, `by` | `api::requests` (decline) | `agent-resume`, `member-request-notify`, `posthog` |
| `member_request.expired.v1` | `request` | the pending sweep (`pending::sweep`) | `agent-resume`, `member-request-notify`, `posthog` |
| `member_request.cancelled.v1` | `request`, `actor` | `tools::pending` (cancel), `api::requests`, directory sync (member removed) | `member-request-notify`, `posthog` |
| `tool_task.created.v1` | `task`, `kind`, `agent` | `tools::session` (handoff), `tools::helpers` (create; `kind` is `helper`) | `helper-run`, `posthog` |
| `tool_task.updated.v1` | `task` | `tools::helpers` (update: new instructions for a running helper) | `helper-run` |
| `tool_task.completed.v1` | `task`, `outcome` | `api::browser` (release), `tools::session` (close, the session sweep), `tools::helpers` (delete), `api::conversations` (a helper's turn settles), directory sync (member removed) | `agent-resume`, `helper-run`, `posthog` |
| `agent_thread.opened.v1` | `thread`, `agent`, `target`, `hop` | `tools::agent_threads` (`agents.ask`; ORY-232) | `posthog` |
| `agent_message.posted.v1` | `thread`, `message`, `side` (`asker`, `target`) | `tools::agent_threads` (`agents.ask`, `agents.reply` when nothing private was used) | `agent-thread` |
| `agent_message.held.v1` | `thread`, `message` | `tools::agent_threads` (`agents.reply` on the answering side, when the thread used something private or unknown) | `posthog` |
| `agent_message.released.v1` | `thread`, `message`, `by`, `path` (`send`, `edit`) | `api::agent_threads` (the owner sends a held reply) | `agent-thread`, `posthog` |
| `agent_message.declined.v1` | `thread`, `message`, `by` | `api::agent_threads` (the owner declines a held reply) | `agent-thread`, `posthog` |
| `agent_thread.closed.v1` | `thread`, `reason` (`closed`, `expired`, `cancelled`) | `tools::agent_threads` (`agents.close`), the pending sweep, directory sync (member removed) | `agent-thread`, `posthog` |

`tool.called.v1` (ORY-142) is the busiest type, one per gated call, so most of the `posthog`
queue's volume. It is published in the gate's transaction with the call's audit row, so every
decided call counts exactly once. `outcome` is `ran`, `asked` or `refused`; `principal` is `member`,
`agent` (a scheduled run) or `team` (a team bot); `refusal` is the gate's reason code; `approval` is
the approval an ask opened or a run spent, so an approved call's run links to its ask, and the
approval's decision publishes no `tool.called.v1` of its own. It never carries arguments, results
or text. PostHog's `tool_called` adds `app` and `action`, split from a Composio tool id (`gmail`,
`fetch_emails`); the event itself does not repeat them.

- A refusal the gate makes before it can read whom the call is for (an unknown or another agent's
  run, or `internal` when the database failed) still publishes `refused`, with no `member` so a team
  bot's call is never credited to its speaker. Those refusals may have no audit row: audit rows need
  a member.
- `confirm_recipient`'s stop (`mcp.rs`, before the gate) publishes nothing: the gate never decided.
- `tool.failed.v1` follows a `ran` that did not succeed at the tool. `reason` is the tool's own
  refusal code (`not_connected`…), `invalid_args` or `backend`; never the backend's detail. It is
  published after the tool returns, in its own transaction, so a dropped request or a crash in
  between loses only that failure's detail, never the call's `ran` or its audit row.

`member.*` and `organization.created.v1` are also written to `lifecycle_log` in the same
transaction. `invite.*` are not: an invitee is no member yet. `team.*` are not either. A member leaving the org publishes
`member.removed.v1` only, not a `team.member_removed.v1` per team, and a team's deletion only
`team.deleted.v1`: subscribers that track team membership drop those rows on either. The invitation email is sent from WorkOS's own
`invitation.created` and `invitation.resent` events (ORY-60), never from `invite.*`, so an invite
sent from the WorkOS dashboard gets one too and none gets two. `email.bounced.v1` and `email.complained.v1` come from outside (SES, through
the feedback queue only its EventBridge rule may write to) and are published by the core after it
suppresses the address, as rule 8 of ORY-70 asks of outside sources. Subscribers and the types they take are `local.consumers` in
`infra/envs/dev/events.tf`; the `email` subscriber exists only while `email_enabled` is on, and
`approval-notify`, `card-update` and `channel-cleanup` only while `channels_enabled` is on
([channels.md](channels.md), section 10.3).

The agent tools' types (memory, schedules, member requests, tool tasks) are typed and listed here
ahead of their publishers; each stream publishes its own ([tools.md](tools.md), section 8). Their
`data` never carries memory text, queries, questions, answers, prompts, cron expressions, titles,
URLs or AgentCore ids; `hop` is the only number. `schedule-sync`, `schedule-run`, `memory-purge`
and `member-request-notify` are the subscribers of tools.md section 9. `agent-resume` wakes the
asking conversation on a settled member request or tool task, keyed by the event id
(`wake:<event id>`), and `member-request-notify` sends its email through the `email` subscriber's
claim in `email_sends`, so neither repeats on a redelivery. `member-request-notify` also starts a
delegated request's drafting conversation on `member_request.delegated.v1`, retried while eve is
down and sent to eve once ([tools.md](tools.md), section 5.7).

## Adding an event or a subscriber

- **An event:** add the variant to `Event` (ids and enums only) and to `samples()`, publish it in
  the transaction that makes the change, regenerate the schema, and add its row above.
- **A subscriber:** a `Handler` (or, for one that only calls an outside service, a
  `BatchHandler` through `batch_consumer`) run through the consumer kit, registered in `core/src/main.rs`
  under the consumer's name; one entry in `local.consumers` (and `receive_limits` if it calls an
  outside service); its queue URL reaches the core as `MANDATE_QUEUE_<NAME>`. Both alarms cover it
  without more work. A batch consumer's redeliveries fail while a crashed attempt's claim is live
  (5 minutes), so give it `receive_limits` with receives × visibility well past that, or an event
  reaches its DLQ before it can be taken again.

## Replay

Consumers refuse an envelope whose `occurred_at` is more than **24 hours** old (`sign::MAX_AGE`):
that bounds how long a captured event can be replayed against us. `occurred_at` is when the event
was written to the outbox, so every replay below works only inside that window. The bus keeps 7
days, but an event older than a day is quarantined by every consumer if it comes back; rebuilding a
subscriber from older history means reading the database, not the bus.

**A dead-letter queue** (after an outage, once the cause is fixed) must be redriven within 24 hours
of the events being written, or every consumer quarantines them as stale (and `events-stale` fires):

```sh
aws sqs start-message-move-task --source-arn <mandate-dev-<name>-dlq.fifo ARN>
```

Each consumer's inbox skips what it already handled, and side effects are keyed by event id, so a
redrive never repeats work that finished.

**Re-publish from the outbox** (a subscriber that was down or newly added, still inside 24 hours),
as the migration role:

```sql
update outbox set sent_at = null
 where created_at > now() - interval '23 hours'
   and type = any(array['approval.requested.v1']);   -- only what the subscriber takes
```

The publisher signs and sends them again within a second. Every other subscriber of those types
receives them too and skips them through its inbox; the new or recovered one handles them.

**Failed rows** (ORY-273): a row the bus refuses for good (any PutEvents entry error but
throttling, internal or unavailable ones, which are retried), or that this core cannot read or sign,
gets `failed_at` and `failure` (the error code only) and is skipped from then on, so it never holds
up the rows behind it. The core logs `outbox row failed` with the event id and code. Once the cause
is fixed, and still inside 24 hours, retry it as the migration role:

```sql
update outbox set failed_at = null, failure = null
 where failed_at is not null
   and created_at > now() - interval '23 hours'
   and id = any(array['<event id>']::uuid[]);
```

**Quarantine:** `events_quarantine` keeps only a digest and the reason (forged, wrong source,
stale, undecodable) of what a consumer refused; the content is never stored. The core logs each one
as `event quarantined` with the consumer and a reason code (`unsigned`, `unknown_key`,
`bad_signature`, `wrong_source`, `stale`, `undecodable`), which the alarms above count.

**Retention** (`events::prune`, hourly): sent outbox rows and `events_inbox` rows go after 7 days,
well past the 24-hour replay window, and `events_quarantine` rows after 30. The app role deletes
event bookkeeping only through `prune_outbox`, `prune_events_inbox` and `prune_events_quarantine`, which hold their cutoffs themselves, so it never touches an unsent, recent or replayable row.
