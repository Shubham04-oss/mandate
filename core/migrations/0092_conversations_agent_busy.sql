-- no-transaction
-- ORY-241: an agent's live state and current task read its open, busy chats; see 0056 for why it
-- is alone here. Partial, so it holds only the few chats working or waiting now. Additive only.
create index concurrently conversations_agent_busy on conversations (tenant_id, agent, updated_at desc)
  where finished_at is null and state in ('working', 'waiting');
