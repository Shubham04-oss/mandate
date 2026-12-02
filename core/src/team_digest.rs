//! The daily team digest (ORY-218): once a day, for the previous UTC day, each team whose bots did
//! anything gets one row of counts from the core's own rows (audit, approvals, member requests),
//! with `team.digest_ready.v1` in the same transaction. The inbox shows it to the team's current
//! members (`api::inbox`). Ids and counts only: never arguments, message text or prompts.
use crate::api::approvals::UNDECIDED;
use crate::events::{self, Event};
use crate::ids::{MemberId, TeamId, TenantId};
use crate::store::{Store, StoreError, Tx};
use serde_json::{Value, json};
use time::{Date, Duration, OffsetDateTime, UtcOffset};
use uuid::Uuid;

/// How often the run looks for a day to build; the first look is at start.
const EVERY: std::time::Duration = std::time::Duration::from_secs(600);
/// A day is built only this long after it ends, so most rows written in its last moments have
/// committed: a row's time is its transaction's start, so one still open this long after is missed.
const SETTLE: Duration = Duration::minutes(5);

/// What a team's bots did in one day.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub calls_run: i32,
    pub asks_approved: i32,
    pub asks_denied: i32,
    pub asks_expired: i32,
    pub requests_answered: i32,
    pub refused: i32,
    pub withheld: i32,
}

impl Counts {
    /// One line from the counts alone: what ran, what people decided, what was stopped.
    pub fn summary(&self, day: Date) -> String {
        let parts = [
            (self.calls_run, "call run", "calls run"),
            (self.asks_approved, "ask approved", "asks approved"),
            (self.asks_denied, "ask denied", "asks denied"),
            (self.asks_expired, "ask expired", "asks expired"),
            (
                self.requests_answered,
                "request answered",
                "requests answered",
            ),
            (self.refused, "call refused", "calls refused"),
            (self.withheld, "message withheld", "messages withheld"),
        ];
        let said: Vec<String> = parts
            .into_iter()
            .filter(|(n, ..)| *n > 0)
            .map(|(n, one, many)| format!("{n} {}", if n == 1 { one } else { many }))
            .collect();
        format!("{day}: {}", said.join(", "))
    }

    /// The day and its counts, as the inbox item carries them.
    pub fn json(&self, day: Date) -> Value {
        json!({
            "day": day.to_string(),
            "calls_run": self.calls_run,
            "asks_approved": self.asks_approved,
            "asks_denied": self.asks_denied,
            "asks_expired": self.asks_expired,
            "requests_answered": self.requests_answered,
            "refused": self.refused,
            "withheld": self.withheld,
        })
    }
}

/// A built digest, as its team's members read it.
#[derive(Debug, Clone)]
pub struct Digest {
    pub id: Uuid,
    pub team: String,
    pub day: Date,
    pub created_at: OffsetDateTime,
    pub counts: Counts,
}

/// The UTC day a run at `now` builds: the last one that ended at least `SETTLE` ago.
// ponytail: only that day is built, so a day after which no core ran for a whole day is skipped.
pub fn day_for(now: OffsetDateTime) -> Option<Date> {
    (now - SETTLE)
        .to_offset(UtcOffset::UTC)
        .date()
        .previous_day()
}

/// Each team in `$4`'s counts for the day `[$2, $3)`, inserted as digest `$1` where any is
/// non-zero. Only the team's own bots count, so no member's private agent or requests show to their
/// teammates.
fn insert_sql() -> String {
    format!(
        "with bots as ( \
           select g.id, g.owner_team as team from agents g \
           where g.tenant_id = current_setting('mandate.tenant', true) and g.kind = 'team'), \
         calls as ( \
           select b.team, count(*) filter (where x.decision = 'run') as run, \
             count(*) filter (where x.decision = 'refuse') as refused, \
             count(*) filter (where x.decision = 'withheld') as withheld \
           from audit x join bots b on b.id = x.agent \
           where x.tenant_id = current_setting('mandate.tenant', true) \
           and x.at >= $2 and x.at < $3 group by b.team), \
         asks as ( \
           select b.team, \
             count(*) filter (where a.approved_at >= $2 and a.approved_at < $3) as approved, \
             count(*) filter (where a.denied_at >= $2 and a.denied_at < $3) as denied, \
             count(*) filter (where {UNDECIDED} and a.expires_at >= $2 and a.expires_at < $3) \
               as expired \
           from approvals a join bots b on b.id = a.agent \
           where a.tenant_id = current_setting('mandate.tenant', true) \
           and ((a.approved_at >= $2 and a.approved_at < $3) \
             or (a.denied_at >= $2 and a.denied_at < $3) \
             or (a.expires_at >= $2 and a.expires_at < $3)) \
           group by b.team), \
         answered as ( \
           select b.team, count(*) as n from pending_items p join bots b on b.id = p.agent \
           where p.tenant_id = current_setting('mandate.tenant', true) \
           and p.kind = 'member_request' and p.state = 'answered' \
           and p.settled_at >= $2 and p.settled_at < $3 group by b.team), \
         counted as ( \
           select t.id as team, coalesce(c.run, 0)::int as calls_run, \
             coalesce(c.refused, 0)::int as refused, coalesce(c.withheld, 0)::int as withheld, \
             coalesce(k.approved, 0)::int as asks_approved, \
             coalesce(k.denied, 0)::int as asks_denied, \
             coalesce(k.expired, 0)::int as asks_expired, \
             coalesce(r.n, 0)::int as requests_answered \
           from teams t left join calls c on c.team = t.id left join asks k on k.team = t.id \
           left join answered r on r.team = t.id \
           where t.tenant_id = current_setting('mandate.tenant', true) and t.id = any($4)) \
         insert into team_digests (tenant_id, team, day, calls_run, refused, withheld, \
           asks_approved, asks_denied, asks_expired, requests_answered) \
         select current_setting('mandate.tenant'), team, $1, calls_run, refused, withheld, \
           asks_approved, asks_denied, asks_expired, requests_answered from counted \
         where calls_run + refused + withheld + asks_approved + asks_denied + asks_expired \
           + requests_answered > 0 \
         order by team \
         on conflict (tenant_id, team, day) do nothing returning id, team"
    )
}

/// The team ids `TeamId` accepts. One it refuses (as an older directory sync could have stored) is
/// logged and skipped, so it costs that team its digest, not the tenant's whole day.
fn valid_teams(tenant: &TenantId, teams: Vec<String>) -> Vec<String> {
    teams
        .into_iter()
        .filter(|t| match TeamId::parse(t) {
            Ok(_) => true,
            Err(e) => {
                tracing::warn!(
                    tenant = %tenant,
                    error = %e,
                    "team digest skipped a team with a bad id"
                );
                false
            }
        })
        .collect()
}

/// Builds `tenant`'s digests for `day_for(now)`, once: claims the day, writes a digest
/// for each team with anything to count and publishes `team.digest_ready.v1` for each, all in
/// `tx` (`tenant`'s). Returns the digests made; none if the day was already built or nothing
/// happened.
#[tracing::instrument(name = "team_digest.build", skip_all)]
pub async fn build(
    tx: &mut Tx,
    tenant: &TenantId,
    now: OffsetDateTime,
) -> Result<Vec<Uuid>, StoreError> {
    let Some(day) = day_for(now) else {
        return Ok(vec![]);
    };
    let claimed: Option<Date> = sqlx::query_scalar(
        "insert into team_digest_runs (tenant_id, day) \
         values (current_setting('mandate.tenant'), $1) on conflict do nothing returning day",
    )
    .bind(day)
    .fetch_optional(&mut **tx)
    .await?;
    if claimed.is_none() {
        return Ok(vec![]);
    }
    let teams: Vec<String> = sqlx::query_scalar(
        "select id from teams where tenant_id = current_setting('mandate.tenant', true)",
    )
    .fetch_all(&mut **tx)
    .await?;
    let teams = valid_teams(tenant, teams);
    let from = day.midnight().assume_utc();
    let made: Vec<(Uuid, String)> = sqlx::query_as(sqlx::AssertSqlSafe(insert_sql()))
        .bind(day)
        .bind(from)
        .bind(from + Duration::days(1))
        .bind(&teams)
        .fetch_all(&mut **tx)
        .await?;
    let mut ids = Vec::with_capacity(made.len());
    for (digest, team) in made {
        let team = TeamId::parse(&team)?;
        events::publish(tx, Event::TeamDigestReady { digest, team }).await?;
        ids.push(digest);
    }
    Ok(ids)
}

/// The digests of the teams `member` is on now, made after `since`, newest first. Picked by `day`
/// first (from the day a run at `since` builds), so the unique `(tenant_id, team, day)` index
/// serves it; that day can be up to a day older than `since`, hence the recheck.
pub async fn of_member(
    tx: &mut Tx,
    member: &MemberId,
    since: OffsetDateTime,
    limit: i64,
) -> Result<Vec<Digest>, StoreError> {
    type Row = (
        Uuid,
        String,
        Date,
        OffsetDateTime,
        i32,
        i32,
        i32,
        i32,
        i32,
        i32,
        i32,
    );
    let first = day_for(since).unwrap_or(Date::MIN);
    let rows: Vec<Row> = sqlx::query_as(
        "select d.id, d.team, d.day, d.created_at, d.calls_run, d.asks_approved, \
         d.asks_denied, d.asks_expired, d.requests_answered, d.refused, d.withheld \
         from team_digests d join team_members m on m.tenant_id = d.tenant_id \
           and m.team_id = d.team and m.member_id = $1 \
         where d.tenant_id = current_setting('mandate.tenant', true) and d.day >= $2 \
           and d.created_at > $3 \
         order by d.created_at desc, d.id desc limit $4",
    )
    .bind(member.as_str())
    .bind(first)
    .bind(since)
    .bind(limit)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, team, day, created_at, run, ok, no, gone, answered, refused, withheld)| Digest {
                id,
                team,
                day,
                created_at,
                counts: Counts {
                    calls_run: run,
                    asks_approved: ok,
                    asks_denied: no,
                    asks_expired: gone,
                    requests_answered: answered,
                    refused,
                    withheld,
                },
            },
        )
        .collect())
}

/// One pass over every tenant, each in its own transaction, so one tenant's failure leaves the
/// others built (it is logged and tried again on the next pass).
pub async fn sweep(store: &Store, now: OffsetDateTime) -> Result<usize, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let tenants: Vec<String> = sqlx::query_scalar("select id from tenants order by id")
        .fetch_all(&mut *tx)
        .await?;
    drop(tx);
    let mut n = 0;
    // ponytail: tenants are built one after another; each reads its day through the time indexes
    // (`audit_at`, `approvals_*_at`), but a pass over many tenants is still serial.
    for t in tenants {
        let built = async {
            let tenant = TenantId::parse(&t)?;
            let mut tx = store.begin(&tenant).await?;
            let made = build(&mut tx, &tenant, now).await?;
            tx.commit().await?;
            Ok::<_, StoreError>(made.len())
        }
        .await;
        match built {
            Ok(k) => n += k,
            Err(e) => tracing::error!(error = %e, "team digest failed for a tenant"),
        }
    }
    Ok(n)
}

/// Starts the daily run: every ten minutes, until aborted; a day is built on the first pass after
/// it has ended.
pub fn spawn(store: Store) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            match sweep(&store, OffsetDateTime::now_utc()).await {
                Ok(0) => {}
                Ok(made) => tracing::info!(made, "team digests made"),
                Err(e) => tracing::error!(error = %e, "team digest run failed"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use time::macros::{date, datetime};

    /// Log lines, as JSON.
    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Lines {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_bad_team_id_is_skipped_and_logged_with_its_tenant() {
        let lines = Lines::default();
        let writer = lines.clone();
        let subscriber = tracing_subscriber::fmt()
            .json()
            .with_writer(move || writer.clone())
            .finish();
        let tenant = TenantId::parse("acme").unwrap();
        let kept = tracing::subscriber::with_default(subscriber, || {
            valid_teams(&tenant, vec!["eng".into(), "Odd Team".into(), "ops".into()])
        });
        assert_eq!(kept, ["eng", "ops"]);
        let out = String::from_utf8(lines.0.lock().unwrap().clone()).unwrap();
        let logged: Vec<Value> = out
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let [line] = logged.as_slice() else {
            panic!("one line, got {out}")
        };
        assert_eq!(line["level"], "WARN");
        assert_eq!(
            line["fields"]["message"],
            "team digest skipped a team with a bad id"
        );
        assert_eq!(line["fields"]["tenant"], "acme", "{line}");
        // The id itself is never logged: only why it was refused.
        assert!(!out.contains("Odd Team"), "{out}");
    }

    #[test]
    fn a_run_builds_the_day_that_ended_once_it_has_settled() {
        assert_eq!(
            day_for(datetime!(2026-11-15 03:00 UTC)),
            Some(date!(2026 - 11 - 14))
        );
        assert_eq!(
            day_for(datetime!(2026-11-15 00:05 UTC)),
            Some(date!(2026 - 11 - 14))
        );
        // Minutes after midnight, the day's last rows may still be committing.
        assert_eq!(
            day_for(datetime!(2026-11-15 00:04:59 UTC)),
            Some(date!(2026 - 11 - 13))
        );
        assert_eq!(
            day_for(datetime!(2026-11-15 23:59:59 UTC)),
            Some(date!(2026 - 11 - 14))
        );
        // The day is UTC's, whatever offset `now` carries.
        assert_eq!(
            day_for(datetime!(2026-11-15 04:00 +05:30)),
            Some(date!(2026 - 11 - 13))
        );
    }

    #[test]
    fn the_summary_names_only_what_happened() {
        let day = date!(2026 - 11 - 14);
        let one = Counts {
            calls_run: 1,
            ..Counts::default()
        };
        assert_eq!(one.summary(day), "2026-11-14: 1 call run");
        let all = Counts {
            calls_run: 12,
            asks_approved: 1,
            asks_denied: 2,
            asks_expired: 1,
            requests_answered: 3,
            refused: 2,
            withheld: 1,
        };
        assert_eq!(
            all.summary(day),
            "2026-11-14: 12 calls run, 1 ask approved, 2 asks denied, 1 ask expired, \
             3 requests answered, 2 calls refused, 1 message withheld"
        );
        assert_eq!(all.json(day)["day"], "2026-11-14");
        assert_eq!(all.json(day)["requests_answered"], 3);
    }
}
