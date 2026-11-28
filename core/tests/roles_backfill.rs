//! ORY-93 owners backfill: each org's earliest active admin becomes owner, in WorkOS and Mandate.
//! DB tests need DATABASE_URL (a superuser) and are `#[ignore]`.
mod common;
use async_trait::async_trait;
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::routing::{get, put};
use common::{admin_pool, app_store};
use mandate::events::Role;
use mandate::ids::{MemberId, TenantId};
use mandate::roles_backfill::{
    Action, BackfillError, Membership, Memberships, Outcome, backfill, failures, summary, tenants,
};
use mandate::store::Store;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// WorkOS in memory: memberships per org, the role updates made, and calls told to fail.
#[derive(Default)]
struct Fake {
    orgs: Mutex<HashMap<String, Vec<Membership>>>,
    fail_list: Vec<String>,
    fail_set: Vec<String>,
    sets: Mutex<Vec<(String, Role)>>,
}

#[async_trait]
impl Memberships for Fake {
    async fn memberships(&self, org: &str) -> Result<Vec<Membership>, BackfillError> {
        if self.fail_list.iter().any(|o| o == org) {
            return Err(BackfillError::Upstream("status 500".into()));
        }
        Ok(self
            .orgs
            .lock()
            .unwrap()
            .get(org)
            .cloned()
            .unwrap_or_default())
    }

    async fn set_role(&self, membership: &str, role: Role) -> Result<(), BackfillError> {
        if self.fail_set.iter().any(|m| m == membership) {
            return Err(BackfillError::Upstream("status 500".into()));
        }
        let mut orgs = self.orgs.lock().unwrap();
        let m = orgs
            .values_mut()
            .flatten()
            .find(|m| m.id == membership)
            .ok_or_else(|| BackfillError::Upstream("status 404".into()))?;
        m.role = role.as_str().to_owned();
        self.sets
            .lock()
            .unwrap()
            .push((membership.to_owned(), role));
        Ok(())
    }
}

impl Fake {
    fn add(&self, org: &str, ms: Vec<Membership>) {
        self.orgs.lock().unwrap().insert(org.to_owned(), ms);
    }

    fn sets(&self) -> Vec<(String, Role)> {
        self.sets.lock().unwrap().clone()
    }

    fn role(&self, membership: &str) -> String {
        let orgs = self.orgs.lock().unwrap();
        let m = orgs.values().flatten().find(|m| m.id == membership);
        m.unwrap().role.clone()
    }
}

/// A membership created `minutes` after a fixed start.
fn m(id: &str, user: &str, role: &str, active: bool, minutes: i64) -> Membership {
    Membership {
        id: id.into(),
        user_id: user.into(),
        role: role.into(),
        active,
        created_at: OffsetDateTime::UNIX_EPOCH
            + Duration::days(20_000)
            + Duration::minutes(minutes),
    }
}

fn uid() -> String {
    Uuid::new_v4().simple().to_string()
}

/// A tenant for a fresh WorkOS org, with `members` as `(member id, workos user id, role)`.
async fn tenant(s: &Store, members: &[(&str, &str, &str)]) -> (TenantId, String) {
    let t = TenantId::parse(&format!("rb-{}", uid())).unwrap();
    let org = format!("org_{}", uid());
    sqlx::query("insert into tenants (id, workos_org_id) values ($1, $2)")
        .bind(t.as_str())
        .bind(&org)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    for (id, user, role) in members {
        sqlx::query(
            "insert into members (tenant_id, id, workos_user_id, email, role) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4)",
        )
        .bind(id)
        .bind(user)
        .bind(format!("{id}@example.com"))
        .bind(role)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    (t, org)
}

async fn role_of(t: &TenantId, member: &str) -> String {
    sqlx::query_scalar("select role from members where tenant_id = $1 and id = $2")
        .bind(t.as_str())
        .bind(member)
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

/// `(member, role, actor kind)` of each `member.role_changed.v1` in the tenant, in order.
async fn role_changes(t: &TenantId) -> Vec<(String, String, String)> {
    sqlx::query_as(
        "select data->>'member', data->>'role', data->'actor'->>'kind' from outbox \
         where tenant_id = $1 and type = 'member.role_changed.v1' order by seq",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

fn outcome(t: &TenantId, membership: Option<&str>, member: Option<&str>, a: Action) -> Outcome {
    Outcome {
        tenant: t.clone(),
        membership: membership.map(Into::into),
        member: member.map(|m| MemberId::parse(m).unwrap()),
        action: a,
    }
}

#[tokio::test]
#[ignore]
async fn dry_run_changes_nothing() {
    let s = app_store().await;
    let (t, org) = tenant(&s, &[("first", "user_first", "admin")]).await;
    let fake = Fake::default();
    fake.add(
        &org,
        vec![
            m("om_first", "user_first", "admin", true, 0),
            m("om_second", "user_second", "admin", true, 5),
        ],
    );
    let tenants = [(t.clone(), org)];
    let out = backfill(&s, &fake, &tenants, false).await;
    assert_eq!(
        out,
        vec![outcome(
            &t,
            Some("om_first"),
            Some("first"),
            Action::WouldPromote
        )]
    );
    assert!(fake.sets().is_empty());
    assert_eq!(fake.role("om_first"), "admin");
    assert_eq!(role_of(&t, "first").await, "admin");
    assert!(role_changes(&t).await.is_empty());
}

/// The earliest active admin wins over a later admin and an earlier inactive one; an inactive
/// owner is no owner. Mandate follows at once, with one event, and a second run changes nothing.
#[tokio::test]
#[ignore]
async fn apply_promotes_the_earliest_active_admin_once() {
    let s = app_store().await;
    let (t, org) = tenant(
        &s,
        &[
            ("gone", "user_gone", "admin"),
            ("creator", "user_creator", "admin"),
            ("later", "user_later", "admin"),
        ],
    )
    .await;
    let fake = Fake::default();
    fake.add(
        &org,
        vec![
            m("om_later", "user_later", "admin", true, 30),
            m("om_ex_owner", "user_ex", "owner", false, -10),
            m("om_gone", "user_gone", "admin", false, 0),
            m("om_plain", "user_plain", "member", true, 5),
            m("om_creator", "user_creator", "admin", true, 10),
        ],
    );
    let tenants = [(t.clone(), org)];
    let out = backfill(&s, &fake, &tenants, true).await;
    assert_eq!(
        out,
        vec![outcome(
            &t,
            Some("om_creator"),
            Some("creator"),
            Action::Promoted
        )]
    );
    assert_eq!(fake.sets(), vec![("om_creator".to_owned(), Role::Owner)]);
    assert_eq!(role_of(&t, "creator").await, "owner");
    assert_eq!(role_of(&t, "later").await, "admin");
    assert_eq!(role_of(&t, "gone").await, "admin");
    let once = vec![(
        "creator".to_owned(),
        "owner".to_owned(),
        "system".to_owned(),
    )];
    assert_eq!(role_changes(&t).await, once);

    let again = backfill(&s, &fake, &tenants, true).await;
    assert_eq!(
        again,
        vec![outcome(&t, Some("om_creator"), None, Action::HasOwner)]
    );
    assert_eq!(fake.sets().len(), 1);
    assert_eq!(role_changes(&t).await, once);
}

/// A run that promoted in WorkOS but failed in the database is healed by the next `--apply`:
/// the linked owner becomes owner in Mandate, once; a dry run leaves it alone.
#[tokio::test]
#[ignore]
async fn apply_syncs_a_workos_owner_mandate_still_has_as_admin() {
    let s = app_store().await;
    let (t, org) = tenant(&s, &[("boss", "user_boss", "admin")]).await;
    let fake = Fake::default();
    fake.add(&org, vec![m("om_boss", "user_boss", "owner", true, 0)]);
    let tenants = [(t.clone(), org)];
    let has_owner = vec![outcome(&t, Some("om_boss"), None, Action::HasOwner)];

    assert_eq!(backfill(&s, &fake, &tenants, false).await, has_owner);
    assert_eq!(role_of(&t, "boss").await, "admin");
    assert!(role_changes(&t).await.is_empty());

    assert_eq!(backfill(&s, &fake, &tenants, true).await, has_owner);
    assert_eq!(role_of(&t, "boss").await, "owner");
    let once = vec![("boss".to_owned(), "owner".to_owned(), "system".to_owned())];
    assert_eq!(role_changes(&t).await, once);

    assert_eq!(backfill(&s, &fake, &tenants, true).await, has_owner);
    assert_eq!(role_changes(&t).await, once);
    assert!(fake.sets().is_empty());
}

#[tokio::test]
#[ignore]
async fn an_org_with_an_owner_is_skipped() {
    let s = app_store().await;
    let (t, org) = tenant(&s, &[("admin", "user_admin", "admin")]).await;
    let fake = Fake::default();
    fake.add(
        &org,
        vec![
            m("om_admin", "user_admin", "admin", true, 0),
            m("om_owner", "user_owner", "owner", true, 10),
        ],
    );
    let out = backfill(&s, &fake, &[(t.clone(), org)], true).await;
    assert_eq!(
        out,
        vec![outcome(&t, Some("om_owner"), None, Action::HasOwner)]
    );
    assert!(fake.sets().is_empty());
    assert_eq!(role_of(&t, "admin").await, "admin");
    assert!(role_changes(&t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn an_org_with_no_active_admin_is_reported() {
    let s = app_store().await;
    let (t, org) = tenant(&s, &[("plain", "user_plain", "member")]).await;
    let fake = Fake::default();
    fake.add(
        &org,
        vec![
            m("om_plain", "user_plain", "member", true, 0),
            m("om_gone", "user_gone", "admin", false, 5),
        ],
    );
    let out = backfill(&s, &fake, &[(t.clone(), org)], true).await;
    assert_eq!(out, vec![outcome(&t, None, None, Action::NoAdmin)]);
    assert!(fake.sets().is_empty());
    assert!(role_changes(&t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn an_unlinked_admin_is_promoted_in_workos_only() {
    let s = app_store().await;
    let (t, org) = tenant(&s, &[("other", "user_other", "member")]).await;
    let fake = Fake::default();
    fake.add(&org, vec![m("om_admin", "user_unlinked", "admin", true, 0)]);
    let out = backfill(&s, &fake, &[(t.clone(), org)], true).await;
    assert_eq!(
        out,
        vec![outcome(&t, Some("om_admin"), None, Action::Promoted)]
    );
    assert_eq!(fake.role("om_admin"), "owner");
    assert_eq!(role_of(&t, "other").await, "member");
    assert!(role_changes(&t).await.is_empty());
}

/// A WorkOS failure listing one org, or updating another, is reported; the next org still runs.
#[tokio::test]
#[ignore]
async fn one_orgs_failure_does_not_stop_the_others() {
    let s = app_store().await;
    let (a, org_a) = tenant(&s, &[]).await;
    let (b, org_b) = tenant(&s, &[("b", "user_b", "admin")]).await;
    let (c, org_c) = tenant(&s, &[("c", "user_c", "admin")]).await;
    let mut fake = Fake {
        fail_list: vec![org_a.clone()],
        fail_set: vec!["om_b".into()],
        ..Default::default()
    };
    fake.orgs.get_mut().unwrap().extend([
        (org_b.clone(), vec![m("om_b", "user_b", "admin", true, 0)]),
        (org_c.clone(), vec![m("om_c", "user_c", "admin", true, 0)]),
    ]);
    let out = backfill(
        &s,
        &fake,
        &[(a.clone(), org_a), (b.clone(), org_b), (c.clone(), org_c)],
        true,
    )
    .await;
    let failed = Action::Failed("workos request failed: status 500".into());
    assert_eq!(
        out,
        vec![
            outcome(&a, None, None, failed.clone()),
            outcome(&b, Some("om_b"), None, failed),
            outcome(&c, Some("om_c"), Some("c"), Action::Promoted),
        ]
    );
    assert_eq!(failures(&out), 1 + 1);
    assert_eq!(role_of(&b, "b").await, "admin");
    assert!(role_changes(&b).await.is_empty());
    assert_eq!(role_of(&c, "c").await, "owner");
}

#[tokio::test]
#[ignore]
async fn tenants_lists_every_tenant_with_its_org_as_the_app_role() {
    let s = app_store().await;
    let one = tenant(&s, &[]).await;
    let two = tenant(&s, &[]).await;
    let all = tenants(&s).await.unwrap();
    assert!(all.contains(&one) && all.contains(&two));
}

#[test]
fn each_line_carries_ids_only_and_the_summary_counts() {
    let t = TenantId::parse("acme").unwrap();
    let out = vec![
        outcome(&t, Some("om_1"), Some("m1"), Action::Promoted),
        outcome(&t, Some("om_2"), None, Action::WouldPromote),
        outcome(&t, Some("om_3"), None, Action::HasOwner),
        outcome(&t, None, None, Action::NoAdmin),
        outcome(
            &t,
            None,
            None,
            Action::Failed("workos request failed: status 500".into()),
        ),
    ];
    let lines: Vec<String> = out.iter().map(ToString::to_string).collect();
    assert_eq!(
        lines,
        [
            "tenant=acme membership=om_1 member=m1 action=promoted",
            "tenant=acme membership=om_2 member=- action=would_promote",
            "tenant=acme membership=om_3 member=- action=has_owner",
            "tenant=acme membership=- member=- action=no_admin_to_promote",
            "tenant=acme membership=- member=- action=failed error=\"workos request failed: status 500\"",
        ]
    );
    assert_eq!(
        summary(&out),
        "5 tenants: 1 promoted, 1 would promote, 1 has owner, 1 no admin to promote, 1 failed"
    );
}

/// A membership as the WorkOS API returns it.
fn wire(id: &str, status: &str, role: &str, created_at: &str) -> Value {
    json!({
        "object": "organization_membership", "id": id, "user_id": format!("user_{id}"),
        "organization_id": "org_1", "status": status, "directory_managed": false,
        "created_at": created_at, "updated_at": created_at,
        "role": { "slug": role }, "roles": [{ "slug": role }],
        "user": {
            "object": "user", "id": format!("user_{id}"), "email": "someone@example.com",
            "email_verified": true, "created_at": created_at, "updated_at": created_at
        }
    })
}

fn at(s: &str) -> OffsetDateTime {
    OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).unwrap()
}

type Seen = Arc<Mutex<Vec<String>>>;

/// The real client against a local WorkOS stand-in: it pages through every membership of only
/// the active ones in the org, maps their fields, and updates the role by membership id.
#[tokio::test]
async fn the_workos_client_pages_maps_and_updates() {
    async fn list(
        State(seen): State<Seen>,
        Query(q): Query<HashMap<String, String>>,
    ) -> Json<Value> {
        let mut keys: Vec<_> = q.iter().map(|(k, v)| format!("{k}={v}")).collect();
        keys.sort();
        seen.lock().unwrap().push(format!("GET {}", keys.join("&")));
        Json(match q.get("after").map(String::as_str) {
            None => json!({
                "object": "list",
                "data": [wire("om_1", "active", "admin", "2026-01-01T00:00:00.000Z")],
                "list_metadata": { "after": "om_1" }
            }),
            _ => json!({
                "object": "list",
                "data": [wire("om_2", "inactive", "owner", "2026-02-01T10:30:00.000Z")],
                "list_metadata": { "after": null }
            }),
        })
    }
    async fn update(
        State(seen): State<Seen>,
        Path(id): Path<String>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        seen.lock().unwrap().push(format!("PUT {id} {body}"));
        Json(wire(&id, "active", "owner", "2026-01-01T00:00:00.000Z"))
    }
    let seen = Seen::default();
    let app = axum::Router::new()
        .route("/user_management/organization_memberships", get(list))
        .route(
            "/user_management/organization_memberships/{id}",
            put(update),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    let client = workos::Client::builder()
        .api_key("sk_test")
        .base_url(format!("http://{addr}"))
        .build();

    let ms = client.memberships("org_1").await.unwrap();
    assert_eq!(
        ms,
        vec![
            Membership {
                id: "om_1".into(),
                user_id: "user_om_1".into(),
                role: "admin".into(),
                active: true,
                created_at: at("2026-01-01T00:00:00Z"),
            },
            Membership {
                id: "om_2".into(),
                user_id: "user_om_2".into(),
                role: "owner".into(),
                active: false,
                created_at: at("2026-02-01T10:30:00Z"),
            },
        ]
    );
    client.set_role("om_1", Role::Owner).await.unwrap();
    assert_eq!(
        *seen.lock().unwrap(),
        [
            "GET limit=100&order=asc&organization_id=org_1&statuses=active",
            "GET after=om_1&limit=100&order=asc&organization_id=org_1&statuses=active",
            "PUT om_1 {\"role_slug\":\"owner\"}",
        ]
    );
}
