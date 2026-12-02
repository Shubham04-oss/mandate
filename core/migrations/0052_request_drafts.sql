-- ORY-212: brokered answers. Every tool call that runs in a drafting conversation is recorded as a
-- source of its request's answer; an answer that used anything private to the asked member is held
-- as a draft for them to send, edit, replace or decline. Additive only: the previous release
-- neither reads nor writes the new columns or table.

-- The held draft (screened before it was stored) and the audience it was drafted for.
alter table member_requests add column draft text;
alter table member_requests add column draft_audience text check (draft_audience in ('asker', 'thread'));
alter table member_requests add column drafted_at timestamptz;
-- How the answer went: auto-sent (nothing private), the held draft sent as is or edited, or the
-- asked member's own words. Null for answers before this release.
alter table member_requests add column answer_path text
  check (answer_path in ('auto', 'send', 'edit', 'self'));

-- Set when this release delegates, so it records sources from then on. A request delegated by the
-- previous release (which records none) keeps false and its draft is held: fail closed.
alter table member_requests add column sources_tracked boolean not null default false;

-- What a drafting conversation ran, by tool and effect only: never arguments or results.
create table member_request_sources (
  tenant_id text not null,
  id bigserial,
  request uuid not null,
  tool text not null,
  effect text not null check (effect in ('read', 'write', 'external', 'delete')),
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, request) references member_requests (tenant_id, id)
);
create index member_request_sources_request on member_request_sources (tenant_id, request);

alter table member_request_sources enable row level security;
alter table member_request_sources force row level security;
create policy tenant_isolation on member_request_sources
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
