-- The core's auth and invitation emails (core/src/email/auth.rs), sent from WorkOS's own events
-- now that WorkOS sends none. No tenant RLS: these come before anyone is signed in to an org.

-- How far the loop has read WorkOS's event stream.
create table auth_email_cursor (
  id boolean primary key default true check (id),
  after text not null
);

-- One row per WorkOS event the loop claimed, written and committed before SES sees the email,
-- so it is never sent twice. Ids only: never the code, link, token or address.
create table auth_email_sends (
  workos_event text primary key,
  template text not null,
  claimed_at timestamptz not null default now(),
  sent_at timestamptz
);
