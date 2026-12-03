//! Documents the agent read in a conversation (ORY-147): each page `web.read_page` or
//! `web.session.read` returns, and each chart `code.run` saved, is recorded for the person whose
//! call made it, so the web can show it beside the chat. The text is the member's own read, shown only to that member and only as
//! plain text; it never reaches an event, a span or a log.
use crate::assertion::Assertion;
use crate::events::{self, Event};
use crate::gate::args_hash;
use crate::ids::ToolId;
use crate::store::{Store, StoreError, Tx};
use serde_json::{Value, json};
use uuid::Uuid;

/// What a read tool hands over to be recorded.
pub struct Read<'a> {
    pub title: &'a str,
    /// The page asked for, or a browser session's host only (a full address can carry tokens).
    pub url: Option<&'a str>,
    pub body: &'a str,
}

/// Records a page in the caller's open transaction and publishes `document.recorded.v1` with it.
/// Nothing is recorded outside a member's conversation (a scheduled run, a call with no chat).
pub async fn insert(
    tx: &mut Tx,
    who: &Assertion,
    tool: &ToolId,
    args: &Value,
    read: &Read<'_>,
) -> Result<Option<Uuid>, StoreError> {
    let (Some(conversation), Some(member)) = (who.conversation, who.speaker()) else {
        return Ok(None);
    };
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into documents (tenant_id, id, conversation, agent, member, tool, args_hash, \
         source, title, url, body) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, 'web', $7, $8, $9)",
    )
    .bind(id)
    .bind(conversation)
    .bind(who.agent.as_str())
    .bind(member.as_str())
    .bind(tool.as_str())
    .bind(args_hash(args).as_slice())
    .bind(read.title)
    .bind(read.url)
    .bind(read.body)
    .execute(&mut **tx)
    .await?;
    events::publish(
        tx,
        Event::DocumentRecorded {
            document: id,
            agent: who.agent.clone(),
            member: member.clone(),
            conversation,
        },
    )
    .await?;
    Ok(Some(id))
}

/// Records a chart a code run saved (docs/tools.md 20) as a PNG, under its file name, like a page:
/// for the speaker only, and only in a member's conversation.
pub async fn insert_image(
    tx: &mut Tx,
    who: &Assertion,
    tool: &ToolId,
    args: &Value,
    title: &str,
    png: &[u8],
) -> Result<Option<Uuid>, StoreError> {
    let (Some(conversation), Some(member)) = (who.conversation, who.speaker()) else {
        return Ok(None);
    };
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into documents (tenant_id, id, conversation, agent, member, tool, args_hash, \
         source, title, body, media_type, data) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, 'code', $7, '', \
         'image/png', $8)",
    )
    .bind(id)
    .bind(conversation)
    .bind(who.agent.as_str())
    .bind(member.as_str())
    .bind(tool.as_str())
    .bind(args_hash(args).as_slice())
    .bind(title)
    .bind(png)
    .execute(&mut **tx)
    .await?;
    events::publish(
        tx,
        Event::DocumentRecorded {
            document: id,
            agent: who.agent.clone(),
            member: member.clone(),
            conversation,
        },
    )
    .await?;
    Ok(Some(id))
}

/// Records a page in its own transaction, for a tool that holds no transaction of its own.
pub struct Documents {
    pub store: Store,
}

impl Documents {
    /// A failure to record never fails the read: the page still reaches the agent, and the chat
    /// just shows no card for it.
    pub async fn record(&self, who: &Assertion, tool: &ToolId, args: &Value, read: &Read<'_>) {
        let result = async {
            let mut tx = self.store.begin(&who.tenant).await?;
            insert(&mut tx, who, tool, args, read).await?;
            tx.commit().await?;
            Ok::<(), StoreError>(())
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(error = %e, tool = %tool, "a read document could not be recorded");
        }
    }
}

/// Ties the newest unlinked document of a settled call to eve's call id, and returns the chat
/// event that shows it: its id, title, address, source and reader, never its text.
/// ponytail: matched by conversation, tool and argument hash, since MCP never learns eve's call
/// id; two identical reads in one conversation settle newest first, which shows the same page.
pub async fn settle(
    tx: &mut Tx,
    conversation: Uuid,
    call: &str,
    tool: &ToolId,
    args: &Value,
) -> Result<Option<Value>, sqlx::Error> {
    let row: Option<(Uuid, String, Option<String>, String, String)> = sqlx::query_as(
        "update documents set call_id = $4 \
         where tenant_id = current_setting('mandate.tenant', true) and id = ( \
           select id from documents \
           where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
             and tool = $2 and args_hash = $3 and call_id is null \
           order by created_at desc limit 1) \
         returning id, title, url, source, member",
    )
    .bind(conversation)
    .bind(tool.as_str())
    .bind(args_hash(args).as_slice())
    .bind(call)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(id, title, url, source, member)| {
        json!({
            "id": id.to_string(), "title": title, "url": url, "source": source, "call": call,
            "member": member,
        })
    }))
}
