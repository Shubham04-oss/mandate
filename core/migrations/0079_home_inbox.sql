-- ORY-243: Home's cross-app inbox. The person's own agent files messages to them from their own
-- Slack, Gmail, Linear and GitHub connections (`inbox.add`), each with a short triage note. Text is
-- screened and guarded before it lands, shown only to that person, and deleted 7 days after it
-- was filed (owner's decision, 2026-12-03). Additive.
create table home_inbox_items (
  tenant_id text not null,
  id uuid not null,
  -- Whose inbox: the speaker, or a run's creator; the agent is always their own operator.
  member text not null,
  app text not null check (app in ('slack', 'gmail', 'linear', 'github')),
  -- The app's own id for the message, thread or notification; one item per id.
  ref text not null check (length(ref) between 1 and 256),
  agent text not null,
  sender text check (length(sender) between 1 and 80),
  subject text check (length(subject) between 1 and 200),
  body text not null check (length(body) between 1 and 2000),
  note text check (length(note) between 1 and 280),
  -- An https link into the app itself, never anywhere else.
  url text check (length(url) <= 500),
  state text not null default 'open' check (state in ('open', 'done', 'handed')),
  received_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  settled_at timestamptz,
  -- The chat a "Hand to" started with the item attached.
  conversation uuid,
  expires_at timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, member) references members (tenant_id, id) on delete cascade,
  check ((state = 'open') = (settled_at is null)),
  check ((state = 'handed') = (conversation is not null))
);
create unique index home_inbox_items_ref on home_inbox_items (tenant_id, member, app, ref);
create index home_inbox_items_member on home_inbox_items (tenant_id, member, state, received_at desc);
create index home_inbox_items_expiry on home_inbox_items (tenant_id, expires_at);

alter table home_inbox_items enable row level security;
alter table home_inbox_items force row level security;
create policy tenant_isolation on home_inbox_items
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
