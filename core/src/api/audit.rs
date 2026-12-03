//! The admin audit log (ORY-209): every raw audit row of the org, filtered in the core, as JSON
//! pages or a capped CSV. Org owners and admins only, checked in the request's transaction; each
//! read writes its own audit row (the reader and the filter, ids only).
use crate::api::org::{PAGE, bounded, is_admin, ts};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState};
use crate::gate::args_hash;
use crate::ids::{AgentId, MemberId, TeamId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use http::{HeaderValue, header};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// The most rows one CSV export carries; `X-Mandate-Row-Cap` states it.
pub const CSV_CAP: i64 = 50_000;
pub const CAP_HEADER: &str = "x-mandate-row-cap";
pub const TRUNCATED_HEADER: &str = "x-mandate-truncated";

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/audit", get(list))
        .route("/v1/audit.csv", get(export))
        .route("/v1/audit/{id}", get(one))
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct FilterQuery {
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    person: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    team: Option<String>,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    decision: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

/// A validated filter: only ids, a decision word and timestamps ever reach SQL or the audit row.
#[derive(Debug, Default, PartialEq)]
struct Filter {
    cursor: Option<i64>,
    person: Option<MemberId>,
    agent: Option<AgentId>,
    team: Option<TeamId>,
    tool: Option<ToolId>,
    decision: Option<String>,
    from: Option<OffsetDateTime>,
    to: Option<OffsetDateTime>,
}

fn opt<T, E>(
    v: Option<String>,
    parse: impl Fn(&str) -> Result<T, E>,
) -> Result<Option<T>, ApiError> {
    bounded(v, 64)?
        .map(|v| parse(&v).map_err(|_| ApiError::invalid_input()))
        .transpose()
}

/// Decisions are fixed words (`run`, `ask`, `grant_created`, ...): lowercase letters and `_`.
fn decision(s: &str) -> Result<String, ()> {
    if !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        Ok(s.to_owned())
    } else {
        Err(())
    }
}

fn row_id(s: &str) -> Result<i64, ()> {
    s.parse::<u64>()
        .ok()
        .and_then(|c| i64::try_from(c).ok())
        .ok_or(())
}

impl Filter {
    fn parse(q: FilterQuery) -> Result<Self, ApiError> {
        let f = Filter {
            cursor: opt(q.cursor, row_id)?,
            person: opt(q.person, MemberId::parse)?,
            agent: opt(q.agent, AgentId::parse)?,
            team: opt(q.team, TeamId::parse)?,
            tool: opt(q.tool, ToolId::parse)?,
            decision: opt(q.decision, decision)?,
            from: opt(q.from, |v| OffsetDateTime::parse(v, &Rfc3339))?,
            to: opt(q.to, |v| OffsetDateTime::parse(v, &Rfc3339))?,
        };
        if let (Some(a), Some(b)) = (f.from, f.to)
            && a > b
        {
            return Err(ApiError::invalid_input());
        }
        Ok(f)
    }

    /// The filter as the read's audit row records it: validated values only, in a fixed order.
    fn describe(&self) -> String {
        let t = |v: Option<OffsetDateTime>| v.and_then(|v| v.format(&Rfc3339).ok());
        [
            ("person", self.person.as_ref().map(|v| v.to_string())),
            ("agent", self.agent.as_ref().map(|v| v.to_string())),
            ("team", self.team.as_ref().map(|v| v.to_string())),
            ("tool", self.tool.as_ref().map(|v| v.to_string())),
            ("decision", self.decision.clone()),
            ("from", t(self.from)),
            ("to", t(self.to)),
            ("cursor", self.cursor.map(|v| v.to_string())),
        ]
        .into_iter()
        .filter_map(|(k, v)| v.map(|v| format!("{k}={v}")))
        .collect::<Vec<_>>()
        .join("&")
    }
}

const COLS: &str = "u.id, u.at, u.agent, u.member, u.principal_kind, u.tool, u.decision, u.reason, \
     u.approval_id, u.approved_by, u.space, u.run";

/// Every filter is a bind; a null one matches all. `team` matches a call by the team's bot or by
/// a current member of the team.
const FILTERED: &str = "from audit u where u.tenant_id = current_setting('mandate.tenant', true) \
     and ($1::bigint is null or u.id < $1) \
     and ($2::text is null or u.member = $2) \
     and ($3::text is null or u.agent = $3) \
     and ($4::text is null or exists (select 1 from agents g where g.tenant_id = u.tenant_id \
       and g.id = u.agent and g.owner_team = $4) \
       or exists (select 1 from team_members tm where tm.tenant_id = u.tenant_id \
       and tm.team_id = $4 and tm.member_id = u.member)) \
     and ($5::text is null or u.tool = $5) \
     and ($6::text is null or u.decision = $6) \
     and ($7::timestamptz is null or u.at >= $7) \
     and ($8::timestamptz is null or u.at < $8) \
     order by u.id desc limit $9";

/// One audit row, exactly its stored fields (the arguments' hash left out).
struct AuditRow {
    id: i64,
    at: OffsetDateTime,
    agent: String,
    member: String,
    principal_kind: String,
    tool: String,
    decision: String,
    reason: Option<String>,
    approval_id: Option<Uuid>,
    approved_by: Option<String>,
    space: Option<String>,
    run: Option<Uuid>,
}

impl AuditRow {
    fn from_row(r: &PgRow) -> Result<Self, sqlx::Error> {
        Ok(AuditRow {
            id: r.try_get("id")?,
            at: r.try_get("at")?,
            agent: r.try_get("agent")?,
            member: r.try_get("member")?,
            principal_kind: r.try_get("principal_kind")?,
            tool: r.try_get("tool")?,
            decision: r.try_get("decision")?,
            reason: r.try_get("reason")?,
            approval_id: r.try_get("approval_id")?,
            approved_by: r.try_get("approved_by")?,
            space: r.try_get("space")?,
            run: r.try_get("run")?,
        })
    }

    fn json(&self) -> Value {
        json!({
            "id": self.id.to_string(),
            "at": ts(self.at),
            "agent": self.agent,
            "member": self.member,
            "principal_kind": self.principal_kind,
            "tool": self.tool,
            "decision": self.decision,
            "reason": self.reason,
            "approval_id": self.approval_id.map(|a| a.to_string()),
            "approved_by": self.approved_by,
            "space": self.space,
            "run": self.run.map(|r| r.to_string()),
        })
    }

    /// The CSV cells, in `CSV_HEADER`'s order and as the JSON spells them.
    fn cells(&self) -> [String; 12] {
        let o = |v: &Option<String>| v.clone().unwrap_or_default();
        [
            self.id.to_string(),
            self.at.format(&Rfc3339).unwrap_or_default(),
            self.agent.clone(),
            self.member.clone(),
            self.principal_kind.clone(),
            self.tool.clone(),
            self.decision.clone(),
            o(&self.reason),
            self.approval_id.map(|a| a.to_string()).unwrap_or_default(),
            o(&self.approved_by),
            o(&self.space),
            self.run.map(|r| r.to_string()).unwrap_or_default(),
        ]
    }
}

const CSV_HEADER: &str =
    "id,at,agent,member,principal_kind,tool,decision,reason,approval_id,approved_by,space,run";

/// A CSV cell a spreadsheet will not run: a leading `= + - @`, tab or CR gets a `'` first, then
/// RFC 4180 quoting.
pub fn csv_cell(v: &str) -> String {
    let v = if v.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{v}")
    } else {
        v.to_owned()
    };
    if v.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v
    }
}

/// Org owners and admins only, read now in this transaction (a demoted or removed admin is out).
async fn admin_tx(s: &ApiState, session: &Session) -> Result<Tx, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    if !is_admin(&mut tx, session).await? {
        return Err(ApiError::forbidden());
    }
    Ok(tx)
}

async fn fetch(tx: &mut Tx, f: &Filter, limit: i64) -> Result<Vec<AuditRow>, StoreError> {
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!("select {COLS} {FILTERED}")))
        .bind(f.cursor)
        .bind(f.person.as_ref().map(MemberId::as_str))
        .bind(f.agent.as_ref().map(AgentId::as_str))
        .bind(f.team.as_ref().map(TeamId::as_str))
        .bind(f.tool.as_ref().map(ToolId::as_str))
        .bind(f.decision.as_deref())
        .bind(f.from)
        .bind(f.to)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows
        .iter()
        .map(AuditRow::from_row)
        .collect::<Result<_, _>>()?)
}

/// Not an agent: names the console in a read's own audit row, so agent filters and counts skip it.
const READER_AGENT: &str = "admin-console";

/// The read's own audit row, in its transaction: the reader in `member`, `READER_AGENT` in `agent`
/// (it can't be empty), what was read in `reason`.
async fn audit_read(
    tx: &mut Tx,
    session: &Session,
    tool: &str,
    decision: &str,
    what: String,
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: AgentId::parse(READER_AGENT)?,
        member: session.member.clone(),
        tool: ToolId::parse(tool)?,
        args_hash: args_hash(&Value::String(what.clone())),
        // Not a call's decision, so Activity's feed leaves it out.
        decision: decision.into(),
        reason: Some(what),
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &entry).await
}

type Q = Result<Query<FilterQuery>, axum::extract::rejection::QueryRejection>;

/// `GET /v1/audit`: newest first, 50 a page; the cursor is the last id shown.
async fn list(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Q,
) -> Result<Json<Value>, ApiError> {
    let mut tx = admin_tx(&s, &session).await?;
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let f = Filter::parse(q)?;
    let mut rows = fetch(&mut tx, &f, PAGE + 1).await?;
    let more = rows.len() as i64 > PAGE;
    rows.truncate(PAGE as usize);
    audit_read(&mut tx, &session, "audit.read", "audit_read", f.describe()).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let next = match rows.last() {
        Some(r) if more => Value::String(r.id.to_string()),
        _ => Value::Null,
    };
    let items: Vec<Value> = rows.iter().map(AuditRow::json).collect();
    Ok(Json(json!({ "items": items, "next": next })))
}

/// Keeps at most `cap` rows of a fetch of `cap + 1`; true when it dropped any (the export is cut).
fn cap_rows<T>(rows: &mut Vec<T>, cap: usize) -> bool {
    let truncated = rows.len() > cap;
    rows.truncate(cap);
    truncated
}

/// `GET /v1/audit.csv`: the same filtered view, at most `CSV_CAP` rows; a cursor pages it too.
async fn export(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Q,
) -> Result<Response, ApiError> {
    let mut tx = admin_tx(&s, &session).await?;
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let f = Filter::parse(q)?;
    // ponytail: built in memory, at most 50,000 short rows (a few MB); stream it if the cap grows.
    let mut rows = fetch(&mut tx, &f, CSV_CAP + 1).await?;
    let truncated = cap_rows(&mut rows, CSV_CAP as usize);
    audit_read(
        &mut tx,
        &session,
        "audit.export",
        "audit_exported",
        f.describe(),
    )
    .await?;
    tx.commit().await.map_err(StoreError::from)?;
    let mut body = String::with_capacity(rows.len() * 160 + CSV_HEADER.len() + 2);
    body.push_str(CSV_HEADER);
    body.push_str("\r\n");
    for r in &rows {
        let line: Vec<String> = r.cells().iter().map(|c| csv_cell(c)).collect();
        body.push_str(&line.join(","));
        body.push_str("\r\n");
    }
    let mut res = body.into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"audit.csv\""),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(CAP_HEADER, HeaderValue::from(CSV_CAP));
    h.insert(
        TRUNCATED_HEADER,
        HeaderValue::from_static(if truncated { "true" } else { "false" }),
    );
    Ok(res)
}

/// `GET /v1/audit/{id}`: one row; for a row with an approval, that approval's decision and every
/// audit row naming it, oldest first (ask, decision, run). Never the approval's arguments.
async fn one(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = admin_tx(&s, &session).await?;
    let id = row_id(&id).map_err(|_| ApiError::not_found())?;
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLS} from audit u where u.tenant_id = current_setting('mandate.tenant', true) \
         and u.id = $1"
    )))
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some(row) = row else {
        return Err(ApiError::not_found());
    };
    let row = AuditRow::from_row(&row).map_err(StoreError::from)?;
    let (approval, chain) = match row.approval_id {
        Some(a) => approval(&mut tx, a).await?,
        None => (Value::Null, Vec::new()),
    };
    audit_read(
        &mut tx,
        &session,
        "audit.read",
        "audit_read",
        format!("id={id}"),
    )
    .await?;
    tx.commit().await.map_err(StoreError::from)?;
    let mut v = row.json();
    v["approval"] = approval;
    v["chain"] = Value::Array(chain);
    Ok(Json(v))
}

async fn approval(tx: &mut Tx, id: Uuid) -> Result<(Value, Vec<Value>), StoreError> {
    let a = sqlx::query(
        "select id, agent, tool, requested_by, requested_at, approved_by, approved_at, denied_by, \
         denied_at, decided_via, expires_at, used_at, expired_at, run from approvals \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let t = |v: Option<OffsetDateTime>| v.map(ts).unwrap_or(Value::Null);
    let approval = match a {
        Some(r) => json!({
            "id": r.try_get::<Uuid, _>("id")?.to_string(),
            "agent": r.try_get::<String, _>("agent")?,
            "tool": r.try_get::<String, _>("tool")?,
            "requested_by": r.try_get::<String, _>("requested_by")?,
            "requested_at": ts(r.try_get("requested_at")?),
            "approved_by": r.try_get::<Option<String>, _>("approved_by")?,
            "approved_at": t(r.try_get("approved_at")?),
            "denied_by": r.try_get::<Option<String>, _>("denied_by")?,
            "denied_at": t(r.try_get("denied_at")?),
            "decided_via": r.try_get::<Option<String>, _>("decided_via")?,
            "expires_at": ts(r.try_get("expires_at")?),
            "used_at": t(r.try_get("used_at")?),
            "expired_at": t(r.try_get("expired_at")?),
            "run": r.try_get::<Option<Uuid>, _>("run")?.map(|r| r.to_string()),
        }),
        None => Value::Null,
    };
    let chain = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLS} from audit u where u.tenant_id = current_setting('mandate.tenant', true) \
         and u.approval_id = $1 order by u.id limit 100"
    )))
    .bind(id)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|r| AuditRow::from_row(r).map(|r| r.json()))
    .collect::<Result<_, _>>()?;
    Ok((approval, chain))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_export_past_the_cap_is_cut_and_says_so() {
        let mut rows = vec![1, 2, 3, 4];
        assert!(cap_rows(&mut rows, 3));
        assert_eq!(rows, vec![1, 2, 3]);
        let mut rows = vec![1, 2, 3];
        assert!(!cap_rows(&mut rows, 3));
        assert_eq!(rows.len(), 3);
    }

    #[test]
    fn the_reader_row_names_the_console_not_a_member() {
        assert!(AgentId::parse(READER_AGENT).is_ok());
        assert!(!READER_AGENT.starts_with("op-") && !READER_AGENT.starts_with("bot-"));
    }

    #[test]
    fn formula_cells_are_defused() {
        for (v, want) in [
            ("=SUM(A1)", "'=SUM(A1)"),
            ("+1", "'+1"),
            ("-bot", "'-bot"),
            ("@x", "'@x"),
            ("\tx", "'\tx"),
            ("\rx", "\"'\rx\""),
            ("=a,b", "\"'=a,b\""),
            ("say \"hi\"", "\"say \"\"hi\"\"\""),
            ("a\nb", "\"a\nb\""),
            ("plain", "plain"),
            ("", ""),
        ] {
            assert_eq!(csv_cell(v), want, "{v:?}");
        }
    }

    #[test]
    fn filters_parse_only_valid_values() {
        let q = |f: fn(&mut FilterQuery)| {
            let mut q = FilterQuery::default();
            f(&mut q);
            Filter::parse(q)
        };
        assert_eq!(q(|_| {}).unwrap(), Filter::default());
        assert!(q(|q| q.person = Some("Bob".into())).is_err());
        assert!(q(|q| q.agent = Some("a b".into())).is_err());
        assert!(q(|q| q.team = Some("x".repeat(65))).is_err());
        assert!(q(|q| q.tool = Some("web/read".into())).is_err());
        assert!(q(|q| q.decision = Some("run;".into())).is_err());
        assert!(q(|q| q.decision = Some("RUN".into())).is_err());
        assert!(q(|q| q.cursor = Some("-1".into())).is_err());
        assert!(q(|q| q.from = Some("yesterday".into())).is_err());
        assert!(
            q(|q| {
                q.from = Some("2026-02-01T00:00:00Z".into());
                q.to = Some("2026-01-01T00:00:00Z".into());
            })
            .is_err(),
            "from after to"
        );
        // Empty values are no filter.
        assert_eq!(
            q(|q| q.person = Some(String::new())).unwrap(),
            Filter::default()
        );
        let f = q(|q| {
            q.person = Some("bob".into());
            q.decision = Some("grant_created".into());
            q.from = Some("2026-01-01T00:00:00Z".into());
            q.cursor = Some("7".into());
        })
        .unwrap();
        assert_eq!(
            f.describe(),
            "person=bob&decision=grant_created&from=2026-01-01T00:00:00Z&cursor=7"
        );
    }
}
