-- Least-privilege grants for the role `mandate serve` connects as. Run after `mandate migrate`:
--   psql "$MANDATE_MIGRATION_DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 -v role=mandate_app -f core/sql/app_role.sql
-- In one transaction: run bare, the gap between "revoke all" and the grants fails live queries.
-- The role must already exist, must log in, and must be neither superuser nor bypassrls (the
-- core refuses such a role). It owns nothing: forced RLS binds it, and it cannot alter tables.
\if :{?role}
\else
  \set role mandate_app
\endif

-- Start from nothing, so a privilege granted by hand earlier does not linger.
revoke all on all tables in schema public from :"role";
revoke all on all sequences in schema public from :"role";
grant usage on schema public to :"role";

-- Tenant tables (RLS forced), each with only what the core does to it.
grant select, insert, update, delete on members, teams, team_members, approvals to :"role";
-- Agents are created by admins (personal operators only via `ensure_personal_agent`); the app disables them.
grant select, update on agents to :"role";
-- Team admins create team bots (ORY-193). No `owner_member`, so the app can never make a personal agent.
grant insert (tenant_id, id, kind, owner_team, name, description) on agents to :"role";
-- Grants: org admins create and revoke them through the core's API (`/v1/grants`); never rewritten.
grant select, insert, delete on grants to :"role";
-- Standing-grant suggestions (ORY-210): made, then settled once; never deleted.
grant select, insert on standing_suggestions to :"role";
grant update (state, decided_by, decided_at, granted) on standing_suggestions to :"role";
-- Append-only: the app can never rewrite or erase history.
grant select, insert on audit to :"role";
grant usage on sequence audit_id_seq to :"role";

-- RLS-free directory tables.
grant select, insert on tenants to :"role";
grant select, insert, update on directory_cursor to :"role";
grant select, insert on directory_dead_letters to :"role";

-- Web sessions (RLS forced): created at sign-in, touched per request, deleted at sign-out.
grant select, insert, update, delete on sessions to :"role";
-- Pending sign-in steps (RLS forced): stored, read and used up, never edited.
grant select, insert, delete on auth_pending to :"role";
-- Sign-in rate counters (RLS-free, hashes only): upserted per attempt, old windows dropped.
grant select, insert, update, delete on rate_limits to :"role";
-- Unconfirmed sign-up passwords (RLS-free; an email and a WorkOS user id, never a password):
-- recorded at sign-up, given the user id, marked when neutralised, deleted once settled.
grant select, insert, delete on sign_up_passwords to :"role";
grant update (workos_user_id, neutralised_at) on sign_up_passwords to :"role";
-- Sign-ups waiting for their emailed code (RLS-free; an email, two names and a code hash): made
-- by sign-up, given a code by the auth email loop, counted and claimed by verify, deleted when
-- spent or expired.
grant select, insert, delete on sign_ups to :"role";
grant update (code_hash, sent_at, sends, wrong_codes, claimed_at) on sign_ups to :"role";
-- A password reset ends the user's sessions in every tenant only through this narrow function.
grant execute on function end_sessions_for_workos_user(text) to :"role";
-- Sign-in gives a member their personal operator only through this narrow function.
grant execute on function ensure_personal_agent(text) to :"role";
-- Events. The outbox is written by `publish`; the publisher may only mark rows sent or failed.
grant select, insert on outbox to :"role";
grant update (sent_at, failed_at, failure) on outbox to :"role";
grant usage on sequence outbox_seq_seq to :"role";
-- Retention deletes only rows sent over 7 days ago, and only through this narrow function.
grant execute on function prune_outbox(integer), prune_events_inbox(integer),
  prune_events_quarantine(integer) to :"role";
-- Append-only: who joined and left is never rewritten.
grant select, insert on lifecycle_log to :"role";
-- RLS-free consumer bookkeeping: the core only records; `on conflict do nothing` needs no SELECT.
grant insert on events_inbox, events_quarantine to :"role";
grant usage on sequence events_quarantine_id_seq to :"role";
-- An outside-call consumer's claims (ORY-276), only through these; none can undo a done row.
grant execute on function claim_events(text, uuid[], integer), finish_events(text, uuid[]),
  release_events(text, uuid[]) to :"role";
-- Email (RLS forced on sends): a claim is released (deleted) only when SES refused the send.
grant select, insert, delete on email_sends to :"role";
grant update (sent_at) on email_sends to :"role";
-- Suppressions are only ever added; an address comes off the list by hand.
grant select, insert on email_suppressions to :"role";
-- Auth and invitation emails (RLS-free, ids only): the cursor moves forward; a claim is
-- released (deleted) only when SES refused the send for now.
grant select, insert, update on auth_email_cursor to :"role";
grant select, insert, delete on auth_email_sends to :"role";
grant update (sent_at) on auth_email_sends to :"role";

-- Conversations (RLS forced). The core moves only a conversation's state, eve session and cursor,
-- and its owner's title, pin and archive (ORY-177); relayed events, approval links and calls are
-- append-only.
grant select, insert on conversations to :"role";
grant update (state, eve_session, eve_cursor, updated_at, finished_at,
  title, title_pending, pinned_at, archived_at) on conversations to :"role";
grant select, insert on conversation_events, conversation_approvals, conversation_calls to :"role";
-- A chat's owner shares it into a team and unshares it (ORY-208); a share is never rewritten.
grant select, insert, delete on conversation_shares to :"role";
-- An admin's access to a member's chat (ORY-213) is a record: never rewritten or deleted.
grant select, insert on conversation_admin_access to :"role";
-- The work state last published per agent (ORY-241): one row per agent, moved as its chats change.
grant select, insert, update (state, updated_at) on agent_states to :"role";
-- ORY-282: insert-only, like audit.
grant select, insert on tool_failures to :"role";
-- Team digests (ORY-218): a tenant's day is claimed and its digests written once; never rewritten.
grant select, insert on team_digests, team_digest_runs to :"role";

-- Channels (RLS forced). Installations are created and disabled, never rewritten otherwise.
grant select, insert on channel_installations to :"role";
grant update (agent, credential_ref, disabled_at) on channel_installations to :"role";
grant select, insert, delete on channel_identities, channel_links to :"role";
grant update (attempts) on channel_links to :"role";
grant select, insert on channel_spaces to :"role";
-- A claim eve never took is deleted so the retry is delivered; RLS limits it to fresh claims.
grant select, insert, delete on channel_inbound to :"role";
-- A direct thread whose account now links to someone else is deleted so it binds anew (ORY-287).
grant select, insert, delete on channel_threads to :"role";
grant update (conversation, last_inbound_at) on channel_threads to :"role";
grant select, insert, delete on channel_messages to :"role";
grant update (external_ref, sent_at) on channel_messages to :"role";
-- RLS-free routes: ids only; added and removed with their tenant rows, never edited.
grant select, insert, delete on channel_installation_routes, channel_identity_routes to :"role";
-- Settings: changed and reset (deleted) by the people settings.md names.
grant select, insert, delete on settings to :"role";
grant update (value, updated_by, updated_at) on settings to :"role";
-- Turns are appended and settled.
grant select, insert on conversation_turns to :"role";
-- A local turn (ORY-304) is also renewed (`seen_at`) and may fall back to eve.
grant update (settled_at, seen_at, fell_back) on conversation_turns to :"role";
-- Spent forward tokens (ORY-104): recorded once, deleted once expired.
grant select, insert, delete on forward_token_uses to :"role";
-- Agent tools, T1 (docs/tools.md 3.2, 3.3). Browser sessions are bookkeeping that mirrors
-- AgentCore; a memory record's index row is only ever marked removed.
grant select, insert on browser_sessions, memory_records to :"role";
grant update (state, last_used_at, closed_at, closed_reason, stopped_at) on browser_sessions to :"role";
grant update (removed_at, removed_by) on memory_records to :"role";
-- Code sandbox sessions (docs/tools.md 20): bookkeeping that mirrors AgentCore, like browser sessions.
grant select, insert on code_sessions to :"role";
grant update (backend_session, busy_until, state, last_used_at, closed_at, closed_reason,
  stopped_at) on code_sessions to :"role";
-- Documents (ORY-147): a page the agent read is recorded once; only its call id is set later.
grant select, insert on documents to :"role";
grant update (call_id) on documents to :"role";
-- Agent tools, T2 (docs/tools.md 4, 6). A schedule is removed by state, never deleted; a run's row
-- records its outcome, conversation and end. conversations.schedule_run, approvals.run and
-- audit.principal_kind/run are set on insert only.
grant select, insert on schedules, schedule_runs to :"role";
grant update (state, run_mode, generation, updated_at, removed_at) on schedules to :"role";
grant update (outcome, conversation, finished_at) on schedule_runs to :"role";
-- Agent tools, T3 (docs/tools.md 5). Pending items move only their state and bookkeeping times; a
-- member request gains its answer or its drafting conversation once. conversations.origin_request
-- and channel_messages.request are set on insert only.
grant select, insert on pending_items, member_requests, tool_tasks to :"role";
grant update (state, settled_at, resumed_at) on pending_items to :"role";
grant update (answer, answer_audience, answered_by, answered_via, delegated_conversation)
  on member_requests to :"role";
-- Brokered answers (ORY-212): a draft is held once and cleared when settled, an answer records its
-- path, delegation marks that sources are recorded; the sources of
-- an answer are appended by the gate and never rewritten.
grant update (draft, draft_audience, drafted_at, answer_path, sources_tracked) on member_requests to :"role";
-- Helper agents (ORY-229): created once with their task; a changed instruction waits in note until
-- the helper's session takes it, and the end records the report once.
grant select, insert on helpers to :"role";
grant update (note, result, finished_at) on helpers to :"role";
grant select, insert on member_request_sources to :"role";
grant usage on sequence member_request_sources_id_seq to :"role";
-- Composio app tools (docs/tools.md 18.3): admins enable and disable apps and edit allow lists;
-- a connection is made pending, activated once, and deleted to end it.
grant select, insert, update, delete on tool_apps, tool_app_allowed to :"role";
grant select, insert, delete on tool_connections to :"role";
grant update (status, expires_at) on tool_connections to :"role";
-- The identity resolver (ORY-110). Nodes follow members, agents and teams through triggers that
-- run as the app; confirmed picks are learned and replaced; a pick is recorded, then confirmed.
-- A removal's trigger deletes what names the person who left.
grant select, insert, delete on directory_nodes to :"role";
grant update (name) on directory_nodes to :"role";
grant select, insert, delete on directory_edges, directory_picks to :"role";
grant update (dst_kind, dst_id, at) on directory_edges to :"role";
grant update (confirmed_at) on directory_picks to :"role";
-- Composio triggers (docs/tools.md 18.8): admins tick trigger types; a trigger is set, paused or
-- removed; routes are ids only and added and removed with their triggers.
grant select, insert, delete on tool_app_triggers to :"role";
grant select, insert, delete on tool_triggers to :"role";
grant update (state) on tool_triggers to :"role";
grant select, insert, delete on tool_trigger_routes to :"role";
-- Memory that learns (ORY-230): a pass is requested once and settled once; memory_records.source
-- is set on insert only.
grant select, insert on memory_learning to :"role";
grant update (state, settled_at) on memory_learning to :"role";
grant update (retired_at, retired_reason) on memory_records to :"role";
-- Home's Today (ORY-242): an agent links a chat to a meeting, a later link replaces its note, and
-- expired links are deleted. Calendar events themselves are never stored.
grant select, insert, delete on today_preps to :"role";
grant update (conversation, note, created_at, expires_at) on today_preps to :"role";
-- Home's inbox (ORY-243): an agent files and re-triages an open item; its person settles it; the
-- retention sweep deletes it 7 days after it was filed.
grant select, insert, delete on home_inbox_items to :"role";
grant update (agent, sender, subject, body, note, url, received_at, updated_at, state, settled_at,
  conversation) on home_inbox_items to :"role";
-- Agent threads (ORY-232): a thread is opened once and only closes; a message is posted once, and
-- a held reply is decided once and delivered once. Sources are appended by the gate, never rewritten.
grant select, insert on agent_threads to :"role";
grant update (state, closed_at) on agent_threads to :"role";
grant select, insert on agent_messages to :"role";
grant update (text, draft, state, path, decided_by, decided_at, delivered_at) on agent_messages to :"role";
grant select, insert on agent_thread_sources to :"role";
grant usage on sequence agent_thread_sources_id_seq to :"role";
