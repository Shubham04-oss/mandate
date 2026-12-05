-- ORY-304: a member's own AI app (Claude Code, Codex, agy) on their Mac can answer their turn in
-- place of eve. Additive only: the previous release never names these columns, and its turns
-- read as answered by Mandate's gateway.

-- Which brain answered a turn.
alter table conversation_turns add column source text not null default 'gateway'
  check (source in ('gateway', 'local_claude', 'local_codex', 'local_agy'));
-- A local turn's opening message (`conversation_events.seq`), handed to eve if the turn falls
-- back to the gateway.
alter table conversation_turns add column message_seq bigint;
create index conversation_turns_open_local on conversation_turns (tenant_id, conversation)
  where settled_at is null and source <> 'gateway';

-- A team admin can turn members' own AI apps off for the team's bots; on by default.
alter table teams add column local_ai_apps boolean not null default true;
