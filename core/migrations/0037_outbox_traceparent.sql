-- The W3C traceparent of the span that published the event (ids only), so the subscriber's span
-- joins the request's trace (ORY-117). Null for events published outside a trace. Numbered 0037
-- to leave 0036 to the open forward-token change (ORY-104).
alter table outbox add column traceparent text;
