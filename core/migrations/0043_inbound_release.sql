-- ORY-114: the gateway claims an event id before forwarding it and releases the claim (deletes the
-- row) when eve never took the forward. Only a claim younger than a minute can be released (a
-- forward lasts at most the 10 s request timeout), so the record of handled events stays the
-- replay defence it is (a Twilio replay is caught by its MessageSid).
create policy release_fresh_claims on channel_inbound as restrictive for delete
  using (at > now() - interval '1 minute');
