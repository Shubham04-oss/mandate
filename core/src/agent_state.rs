//! Each agent's live state (ORY-241): working while any of its open chats works, else waiting
//! while one waits on someone, else idle. A team bot's pause is its own flag (`agent.disabled.v1`),
//! shown over this and never published here.
use crate::events::{self, AgentState, Event};
use crate::ids::AgentId;
use crate::store::{StoreError, Tx};
use uuid::Uuid;

/// The chat an agent is busy with, from `conversations c` where `c.agent` is the agent: a working
/// one before a waiting one, then the latest. Uses `conversations_agent_busy`.
pub(crate) const BUSY: &str = "c.finished_at is null and c.state in ('working', 'waiting') \
     order by c.state = 'working' desc, c.updated_at desc, c.id limit 1";

/// The agent's state now, from its open chats as this statement sees them.
pub async fn current(tx: &mut Tx, agent: &AgentId) -> Result<AgentState, StoreError> {
    let state: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select c.state from conversations c \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.agent = $1 and {BUSY}"
    )))
    .bind(agent.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(state.map_or(AgentState::Idle, |s| AgentState::from_stored(&s)))
}

/// Publishes `agent.state_changed.v1` when the agent's state differs from the last one published.
/// Call after writing its chat, in the same transaction. The state is read after the agent's
/// `agent_states` row is locked, so two chats changing at once publish each change once.
// ponytail: the row is held to commit, so one agent's concurrent chat writes queue behind it.
pub async fn settle(tx: &mut Tx, agent: &AgentId) -> Result<(), StoreError> {
    sqlx::query(
        "insert into agent_states (tenant_id, agent, state) \
         values (current_setting('mandate.tenant'), $1, 'idle') on conflict do nothing",
    )
    .bind(agent.as_str())
    .execute(&mut **tx)
    .await?;
    let last: String = sqlx::query_scalar(
        "select state from agent_states \
         where tenant_id = current_setting('mandate.tenant', true) and agent = $1 for update",
    )
    .bind(agent.as_str())
    .fetch_one(&mut **tx)
    .await?;
    let now = current(tx, agent).await?;
    if now == AgentState::from_stored(&last) {
        return Ok(());
    }
    sqlx::query(
        "update agent_states set state = $2, updated_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and agent = $1",
    )
    .bind(agent.as_str())
    .bind(now.as_str())
    .execute(&mut **tx)
    .await?;
    let event = Event::AgentStateChanged {
        agent: agent.clone(),
        state: now,
    };
    events::publish(tx, event).await
}

/// `settle` for the agent of a chat just written; a chat not in this tenant does nothing.
pub async fn settle_conversation(tx: &mut Tx, conversation: Uuid) -> Result<(), StoreError> {
    let agent: Option<String> = sqlx::query_scalar(
        "select agent from conversations \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(conversation)
    .fetch_optional(&mut **tx)
    .await?;
    match agent {
        Some(a) => settle(tx, &AgentId::parse(&a)?).await,
        None => Ok(()),
    }
}
