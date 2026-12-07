-- ORY-304: a member's own AI app (Claude Code, Codex, agy) on their Mac can answer their turn in
-- place of eve. Additive only: the previous release never names these columns, and its turns
-- read as answered by Mandate's gateway.

-- Which brain answered a turn. The check is `not valid` so adding it scans nothing under the
-- table lock: every existing row takes the default, and new rows are checked as usual.
alter table conversation_turns add column source text not null default 'gateway';
alter table conversation_turns add constraint conversation_turns_source_known
  check (source in ('gateway', 'local_claude', 'local_codex', 'local_agy')) not valid;
-- A local turn's opening message (`conversation_events.seq`), handed to eve if the turn falls
-- back to the gateway.
alter table conversation_turns add column message_seq bigint;
-- When the Mac app last showed a local turn was alive (start or renew); a turn not renewed in
-- time is abandoned and settles at the next start, message or Stop.
alter table conversation_turns add column seen_at timestamptz not null default now();
-- A local turn handed to eve: eve saw its message itself, so it is not one eve is told about.
alter table conversation_turns add column fell_back boolean not null default false;

-- A team admin can turn members' own AI apps off for the team's bots; on by default (Shubham,
-- 7 Dec 2026: the member's own app first, the gateway when it can't answer).
alter table teams add column local_ai_apps boolean not null default true;
