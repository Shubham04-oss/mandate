-- Documents the agent read in a conversation (ORY-147): a page from `web.read_page` or a browser
-- session's `web.session.read`, kept so the person who asked can open it beside the chat. Only
-- the conversation's participants read it (api/documents.rs); its text never reaches an event.
create table documents (
  tenant_id text not null,
  id uuid not null,
  conversation uuid not null,
  agent text not null,
  -- The speaker whose call read it.
  member text not null,
  -- The tool and a hash of its arguments, which the relay matches to eve's call when it settles.
  tool text not null,
  args_hash bytea not null,
  -- eve's call id, set once that call settles; it ties the document to its step in the chat.
  call_id text,
  source text not null check (source in ('web')),
  title text not null,
  -- The page asked for (web.read_page), or a browser session's host only (web.session.read).
  url text,
  -- Page text, capped as the tool's result is (100,000 characters); shown as plain text only.
  body text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create index documents_conversation on documents (tenant_id, conversation, created_at);
create index documents_unlinked on documents (tenant_id, conversation, tool, args_hash)
  where call_id is null;

alter table documents enable row level security;
alter table documents force row level security;
create policy tenant_isolation on documents
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
