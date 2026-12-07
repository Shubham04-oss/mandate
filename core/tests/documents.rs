//! Documents the agent read (ORY-147): `web.read_page` keeps the page for the member whose
//! conversation read it, the relay ties it to its call, and only that conversation's participants
//! read it on the web. Live tests: need DATABASE_URL (a superuser), run with `--ignored`.
mod api_support;
mod common;
use api_support::{add_member, app, call, outbox, personal_agent, tenant};
use async_trait::async_trait;
use common::app_store;
use http::StatusCode;
use mandate::assertion::Assertion;
use mandate::documents::{self, Documents};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::store::Store;
use mandate::tools::browser::{BrowserBackend, Page, ReadPage};
use mandate::tools::{Tool, ToolError};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use url::Url;
use uuid::Uuid;

/// A browser that returns one fixed page.
struct Fixed;

#[async_trait]
impl BrowserBackend for Fixed {
    async fn read_page(&self, _: &Url, _: &[String]) -> Result<Page, ToolError> {
        Ok(Page {
            title: "Refund policy".into(),
            text: "Yearly plans: 30 days.".into(),
            live_view_url: None,
        })
    }
    async fn fill_and_submit(
        &self,
        _: &Url,
        _: &BTreeMap<String, String>,
        _: &[String],
    ) -> Result<Page, ToolError> {
        Err(ToolError::Backend("not in these tests".into()))
    }
}

/// A page whose title Postgres can't store (a NUL byte), so recording it fails.
struct Unstorable;

#[async_trait]
impl BrowserBackend for Unstorable {
    async fn read_page(&self, _: &Url, _: &[String]) -> Result<Page, ToolError> {
        Ok(Page {
            title: "Refund\0policy".into(),
            text: "Yearly plans: 30 days.".into(),
            live_view_url: None,
        })
    }
    async fn fill_and_submit(
        &self,
        _: &Url,
        _: &BTreeMap<String, String>,
        _: &[String],
    ) -> Result<Page, ToolError> {
        Err(ToolError::Backend("not in these tests".into()))
    }
}

fn who(t: &TenantId, member: &str, conversation: Option<Uuid>) -> Assertion {
    Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse(member).unwrap()),
        agent: AgentId::parse(&format!("{member}-bot")).unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

fn read_page(s: &Store) -> ReadPage {
    ReadPage::new(Arc::new(Fixed), vec!["help.acme.com".into()])
        .with_documents(Arc::new(Documents { store: s.clone() }))
}

/// A web conversation of `member`'s with their own agent.
async fn conversation(s: &Store, t: &TenantId, member: &str) -> Uuid {
    let id = Uuid::new_v4();
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state) \
         values (current_setting('mandate.tenant'), $1, $2, $3, 's1', 'Refunds', 'working')",
    )
    .bind(id)
    .bind(member)
    .bind(format!("{member}-bot"))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn seed(s: &Store, t: &TenantId) {
    for m in ["ann", "bob"] {
        add_member(s, t, m, m, false).await;
        personal_agent(s, t, &format!("{m}-bot"), m).await;
    }
}

const ARGS: fn() -> Value = || json!({ "url": "https://help.acme.com/refunds" });

#[tokio::test]
#[ignore]
async fn a_page_read_in_a_conversation_is_kept_for_its_member_and_published_by_id() {
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    let c = conversation(&s, &t, "ann").await;
    let out = read_page(&s)
        .call(&who(&t, "ann", Some(c)), ARGS())
        .await
        .unwrap();
    // the agent still gets the page as before
    assert_eq!(out["title"], "Refund policy");

    let app = app(s.clone());
    let (status, list) = call(
        &app,
        "GET",
        &format!("/v1/conversations/{c}/documents"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let doc = &list["documents"][0];
    assert_eq!(doc["title"], "Refund policy");
    assert_eq!(doc["url"], "https://help.acme.com/refunds");
    assert_eq!(doc["source"], "web");
    // the list carries no text
    assert!(doc.get("text").is_none());

    let id = doc["id"].as_str().unwrap();
    let (status, one) = call(
        &app,
        "GET",
        &format!("/v1/documents/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(one["text"], "Yearly plans: 30 days.");

    // ids only on the bus: never the title, address or text
    let (kind, data) = outbox(&s, &t)
        .await
        .into_iter()
        .find(|(k, _)| k == "document.recorded.v1")
        .unwrap();
    assert_eq!(kind, "document.recorded.v1");
    assert_eq!(data["document"], id);
    assert_eq!(data["member"], "ann");
    let raw = data.to_string();
    assert!(!raw.contains("Refund") && !raw.contains("acme"));
}

#[tokio::test]
#[ignore]
async fn a_chart_is_kept_as_a_png_for_its_member_only() {
    use base64::Engine as _;
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    let c = conversation(&s, &t, "ann").await;
    let png = b"\x89PNG\r\n\x1a\nbars";
    let tool = ToolId::parse("code.run").unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let id = documents::insert_image(
        &mut tx,
        &who(&t, "ann", Some(c)),
        &tool,
        &json!({}),
        "chart.png",
        png,
    )
    .await
    .unwrap()
    .unwrap();
    tx.commit().await.unwrap();
    let app = app(s.clone());
    let (status, one) = call(
        &app,
        "GET",
        &format!("/v1/documents/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            one["source"].as_str(),
            one["title"].as_str(),
            one["media_type"].as_str(),
            one["text"].as_str()
        ),
        (Some("code"), Some("chart.png"), Some("image/png"), Some(""))
    );
    let image = base64::engine::general_purpose::STANDARD
        .decode(one["image"].as_str().unwrap())
        .unwrap();
    assert_eq!(image, png);
    let (status, _) = call(
        &app,
        "GET",
        &format!("/v1/documents/{id}"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A page carries no image fields.
    let out = read_page(&s).call(&who(&t, "ann", Some(c)), ARGS()).await;
    assert!(out.is_ok());
    let (_, list) = call(
        &app,
        "GET",
        &format!("/v1/conversations/{c}/documents"),
        Some((&t, "ann")),
        None,
    )
    .await;
    let page = list["documents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["source"] == "web")
        .unwrap();
    let (_, one) = call(
        &app,
        "GET",
        &format!("/v1/documents/{}", page["id"].as_str().unwrap()),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert!(one.get("image").is_none() && one.get("media_type").is_none());
}

#[tokio::test]
#[ignore]
async fn no_one_outside_the_conversation_or_the_tenant_reads_it() {
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    let c = conversation(&s, &t, "ann").await;
    read_page(&s)
        .call(&who(&t, "ann", Some(c)), ARGS())
        .await
        .unwrap();
    let app = app(s.clone());
    let (_, list) = call(
        &app,
        "GET",
        &format!("/v1/conversations/{c}/documents"),
        Some((&t, "ann")),
        None,
    )
    .await;
    let id = list["documents"][0]["id"].as_str().unwrap().to_owned();

    // a teammate in the same organization
    for uri in [
        format!("/v1/documents/{id}"),
        format!("/v1/conversations/{c}/documents"),
    ] {
        let (status, _) = call(&app, "GET", &uri, Some((&t, "bob")), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
    // a teammate who took part in the same conversation still cannot read Ann's page
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member) \
         values (current_setting('mandate.tenant'), $1, 'bob-turn', 'member', 'bob')",
    )
    .bind(c)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let (status, _) = call(
        &app,
        "GET",
        &format!("/v1/documents/{id}"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, list) = call(
        &app,
        "GET",
        &format!("/v1/conversations/{c}/documents"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["documents"], json!([]));
    // the same member id in another organization
    let other = tenant();
    seed(&s, &other).await;
    let (status, _) = call(
        &app,
        "GET",
        &format!("/v1/documents/{id}"),
        Some((&other, "ann")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // not an id at all
    let (status, _) = call(&app, "GET", "/v1/documents/nope", Some((&t, "ann")), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
#[ignore]
async fn nothing_is_kept_outside_a_members_conversation() {
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    read_page(&s)
        .call(&who(&t, "ann", None), ARGS())
        .await
        .unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from documents")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore]
async fn a_failed_record_never_fails_the_read() {
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    let c = conversation(&s, &t, "ann").await;
    let out = ReadPage::new(Arc::new(Unstorable), vec!["help.acme.com".into()])
        .with_documents(Arc::new(Documents { store: s.clone() }))
        .call(&who(&t, "ann", Some(c)), ARGS())
        .await
        .unwrap();
    // the agent still gets the page; the chat just shows no card for it
    assert_eq!(out["text"], "Yearly plans: 30 days.");
    let mut tx = s.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from documents")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore]
async fn a_settled_call_takes_its_newest_unlinked_document_once() {
    let s = app_store().await;
    let t = tenant();
    seed(&s, &t).await;
    let c = conversation(&s, &t, "ann").await;
    let tool = ToolId::parse("web.read_page").unwrap();
    read_page(&s)
        .call(&who(&t, "ann", Some(c)), ARGS())
        .await
        .unwrap();

    let mut tx = s.begin(&t).await.unwrap();
    let event = documents::settle(&mut tx, c, "call_1", &tool, &ARGS())
        .await
        .unwrap()
        .expect("the read's document");
    assert_eq!(event["title"], "Refund policy");
    assert_eq!(event["call"], "call_1");
    assert!(event.get("text").is_none());
    // the same call settling again finds nothing left to link
    let again = documents::settle(&mut tx, c, "call_2", &tool, &ARGS())
        .await
        .unwrap();
    assert!(again.is_none());
    // other arguments never match
    let other = documents::settle(
        &mut tx,
        c,
        "call_3",
        &tool,
        &json!({ "url": "https://help.acme.com/other" }),
    )
    .await
    .unwrap();
    assert!(other.is_none());
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn documents_are_isolated_by_tenant_under_forced_rls() {
    let pool = common::admin_pool().await;
    let (rls, forced): (bool, bool) = sqlx::query_as(
        "select relrowsecurity, relforcerowsecurity from pg_class where relname = 'documents'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(rls && forced);
    let policy: bool = sqlx::query_scalar(
        "select exists (select 1 from pg_policies where tablename = 'documents' \
         and policyname = 'tenant_isolation')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(policy);
}
