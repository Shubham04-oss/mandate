-- ORY-291: a self-serve sign-up waits here for its emailed code. Nothing reaches WorkOS until the
-- code checks out, so an unverified sign-up claims no email, sets no password or name and leaves
-- no lock row. The password never comes here: the verify step sends it again. Additive only: the
-- previous release never names it. No tenant RLS: a sign-up has no tenant yet.
create table sign_ups (
  id uuid primary key,
  -- As typed (trimmed); WorkOS gets it only once the code is verified.
  email text not null,
  name text not null,
  org_name text not null,
  -- SHA-256 of the id and the code the auth email loop last sent; never the code itself.
  code_hash bytea,
  -- Null while a code is waiting to be sent (sign-up and resend clear it).
  sent_at timestamptz,
  sends integer not null default 0,
  wrong_codes integer not null default 0,
  -- Set while a right code's verify is creating the WorkOS user, so a double submit can't.
  claimed_at timestamptz,
  expires_at timestamptz not null
);
create index sign_ups_unsent on sign_ups (expires_at) where sent_at is null;
create index sign_ups_expiry on sign_ups (expires_at);
