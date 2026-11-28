//! Decision tokens and `Decisions`, the core's handler for approval clicks (docs/channels.md,
//! section 8). A token proves the core made the button, the provider's signature (checked by the
//! gateway) that the click came through the provider, and the linked member who clicked. All three
//! are required; a typed "yes" is none of them.
use super::{ActionReply, ChannelKind, CoreActions};
use crate::api::approvals::{DecideError, decide_approval};
use crate::events::Decision;
use crate::ids::{MemberId, TenantId};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use std::fmt;
use time::OffsetDateTime;
use uuid::Uuid;

const PREFIX: &str = "d1.";
/// Twilio quick-reply ids allow 200 characters; a token never comes close.
pub const MAX_TOKEN_LEN: usize = 180;
const MAC_LEN: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DecisionError {
    #[error("malformed decision token")]
    Malformed,
    #[error("decision token did not verify")]
    BadMac,
    #[error("decision token expired")]
    Expired,
    #[error("MANDATE_DECISION_KEY must be 32 bytes, base64 or base64url")]
    Key,
}

/// `MANDATE_DECISION_KEY`: 32 random bytes, known to the core only. Never printed.
#[derive(Clone)]
pub struct DecisionKey([u8; 32]);

impl fmt::Debug for DecisionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DecisionKey([redacted])")
    }
}

/// What a button says: decide `approval` this way, clicked by `recipient` (`None` on a thread
/// card, where any decider may click), until `expires_at` (the approval's).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionToken {
    pub approval: Uuid,
    pub decision: Decision,
    pub recipient: Option<MemberId>,
    pub expires_at: i64,
}

impl DecisionKey {
    pub fn from_bytes(b: [u8; 32]) -> DecisionKey {
        DecisionKey(b)
    }

    /// The env var's value, base64url or standard base64, padded or not.
    pub fn parse(s: &str) -> Result<DecisionKey, DecisionError> {
        let s = s.trim();
        let bytes = B64
            .decode(s.trim_end_matches('='))
            .or_else(|_| STANDARD.decode(s))
            .map_err(|_| DecisionError::Key)?;
        <[u8; 32]>::try_from(bytes.as_slice())
            .map(DecisionKey)
            .map_err(|_| DecisionError::Key)
    }

    // The tenant is under the MAC but not in the token: a button from one org verifies in no other.
    fn mac(&self, tenant: &TenantId, payload: &[u8]) -> Result<Hmac<Sha256>, DecisionError> {
        // HMAC takes a key of any length, so this never fails.
        let mut m =
            <Hmac<Sha256> as KeyInit>::new_from_slice(&self.0).map_err(|_| DecisionError::Key)?;
        m.update(PREFIX.as_bytes());
        m.update(tenant.as_str().as_bytes());
        m.update(&[0]);
        m.update(payload);
        Ok(m)
    }

    pub fn sign(&self, tenant: &TenantId, t: &DecisionToken) -> Result<String, DecisionError> {
        let member = t.recipient.as_ref().map_or("", MemberId::as_str);
        let mut payload = Vec::with_capacity(26 + member.len());
        payload.extend_from_slice(t.approval.as_bytes());
        payload.push(match t.decision {
            Decision::Approved => b'a',
            Decision::Denied => b'd',
        });
        payload.extend_from_slice(&t.expires_at.to_be_bytes());
        payload.extend_from_slice(member.as_bytes());
        let tag = self.mac(tenant, &payload)?.finalize().into_bytes();
        Ok(format!(
            "{PREFIX}{}.{}",
            B64.encode(&payload),
            B64.encode(&tag[..MAC_LEN])
        ))
    }

    /// The MAC is checked (in constant time) before anything in the payload is read.
    pub fn verify(
        &self,
        tenant: &TenantId,
        token: &str,
        now: i64,
    ) -> Result<DecisionToken, DecisionError> {
        use DecisionError::*;
        if token.len() > MAX_TOKEN_LEN {
            return Err(Malformed);
        }
        let rest = token.strip_prefix(PREFIX).ok_or(Malformed)?;
        let (payload, tag) = rest.split_once('.').ok_or(Malformed)?;
        let payload = B64.decode(payload).map_err(|_| Malformed)?;
        let tag = B64.decode(tag).map_err(|_| Malformed)?;
        if tag.len() != MAC_LEN {
            return Err(Malformed);
        }
        self.mac(tenant, &payload)?
            .verify_truncated_left(&tag)
            .map_err(|_| BadMac)?;
        if payload.len() < 25 {
            return Err(Malformed);
        }
        let approval = Uuid::from_slice(&payload[..16]).map_err(|_| Malformed)?;
        let decision = match payload[16] {
            b'a' => Decision::Approved,
            b'd' => Decision::Denied,
            _ => return Err(Malformed),
        };
        let expires_at = i64::from_be_bytes(payload[17..25].try_into().map_err(|_| Malformed)?);
        let member = std::str::from_utf8(&payload[25..]).map_err(|_| Malformed)?;
        let recipient = match member {
            "" => None,
            m => Some(MemberId::parse(m).map_err(|_| Malformed)?),
        };
        if now >= expires_at {
            return Err(Expired);
        }
        Ok(DecisionToken {
            approval,
            decision,
            recipient,
            expires_at,
        })
    }
}

/// The core's `CoreActions`: an approval click becomes `decide_approval`, the only arbiter, so
/// the first valid signed decision on any channel wins and the rest are "already decided".
pub struct Decisions {
    store: Store,
    key: DecisionKey,
}

impl Decisions {
    pub fn new(store: Store, key: DecisionKey) -> Decisions {
        Decisions { store, key }
    }

    async fn decide(
        &self,
        tenant: &TenantId,
        by: &MemberId,
        t: &DecisionToken,
        via: ChannelKind,
        now: OffsetDateTime,
    ) -> Result<ActionReply, StoreError> {
        let mut tx = self.store.begin(tenant).await?;
        // The clicker's link to this channel is checked again here, in the deciding transaction:
        // an account unlinked since the gateway looked decides nothing.
        if !linked(&mut tx, by, via).await? {
            return Ok(ActionReply::NotAllowed);
        }
        let reply = match decide_approval(&mut tx, t.approval, by, t.decision, now, via).await {
            Ok(_) => ActionReply::Decided(t.decision),
            Err(DecideError::AlreadyDecided) => ActionReply::AlreadyDecided,
            Err(DecideError::Expired) => ActionReply::Expired,
            Err(DecideError::NotFound | DecideError::Forbidden | DecideError::Disabled) => {
                ActionReply::NotAllowed
            }
            Err(DecideError::Store(e)) => return Err(e),
        };
        tx.commit().await?;
        Ok(reply)
    }
}

/// `member` has an account of this kind linked in this tenant.
async fn linked(tx: &mut Tx, member: &MemberId, kind: ChannelKind) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from channel_identities where tenant_id = current_setting('mandate.tenant', true) \
         and member = $1 and kind = $2)",
    )
    .bind(member.as_str())
    .bind(kind.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

#[async_trait]
impl CoreActions for Decisions {
    #[tracing::instrument(name = "approval.click", skip_all, fields(channel.kind = via.as_str(), outcome))]
    async fn handle(
        &self,
        tenant: &TenantId,
        by: &MemberId,
        token: &str,
        via: ChannelKind,
    ) -> ActionReply {
        let now = OffsetDateTime::now_utc();
        let reply = match self.key.verify(tenant, token, now.unix_timestamp()) {
            Err(DecisionError::Expired) => ActionReply::Expired,
            Err(_) => ActionReply::Invalid,
            // A decider's own card works only for that decider; a thread card for any decider.
            Ok(t) if t.recipient.as_ref().is_some_and(|r| r != by) => ActionReply::NotAllowed,
            // The web is not a provider: a click always names the channel it came through.
            Ok(_) if via == ChannelKind::Web => ActionReply::Invalid,
            Ok(t) => match self.decide(tenant, by, &t, via, now).await {
                Ok(r) => r,
                Err(e) => {
                    tracing::error!(error = %e, "approval click failed");
                    ActionReply::Invalid
                }
            },
        };
        tracing::Span::current().record("outcome", format!("{reply:?}").as_str());
        reply
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> DecisionKey {
        DecisionKey::from_bytes([9; 32])
    }

    fn tenant(s: &str) -> TenantId {
        TenantId::parse(s).unwrap()
    }

    fn token(recipient: Option<&str>) -> DecisionToken {
        DecisionToken {
            approval: Uuid::from_u128(0x1234),
            decision: Decision::Approved,
            recipient: recipient.map(|m| MemberId::parse(m).unwrap()),
            expires_at: 1000,
        }
    }

    #[test]
    fn round_trip_and_length() {
        let long = "m".repeat(64);
        for t in [token(None), token(Some("ann")), token(Some(&long))] {
            let s = key().sign(&tenant("acme"), &t).unwrap();
            assert!(s.len() <= MAX_TOKEN_LEN, "{} chars", s.len());
            assert!(s.starts_with("d1."));
            assert_eq!(key().verify(&tenant("acme"), &s, 999), Ok(t));
        }
        let denied = DecisionToken {
            decision: Decision::Denied,
            ..token(None)
        };
        let s = key().sign(&tenant("acme"), &denied).unwrap();
        assert_eq!(key().verify(&tenant("acme"), &s, 0), Ok(denied));
    }

    #[test]
    fn forged_tampered_or_foreign_tokens_are_refused() {
        let s = key().sign(&tenant("acme"), &token(Some("ann"))).unwrap();
        // Another key, another tenant.
        let other = DecisionKey::from_bytes([1; 32]);
        assert_eq!(
            other.verify(&tenant("acme"), &s, 0),
            Err(DecisionError::BadMac)
        );
        assert_eq!(
            key().verify(&tenant("other"), &s, 0),
            Err(DecisionError::BadMac)
        );
        // The payload re-signed as another recipient, decision or approval keeps the old MAC.
        let (_, mac) = s.rsplit_once('.').unwrap();
        for forged in [
            DecisionToken {
                recipient: Some(MemberId::parse("bob").unwrap()),
                ..token(None)
            },
            DecisionToken {
                decision: Decision::Denied,
                ..token(Some("ann"))
            },
            DecisionToken {
                approval: Uuid::from_u128(9),
                ..token(Some("ann"))
            },
            DecisionToken {
                expires_at: i64::MAX,
                ..token(Some("ann"))
            },
        ] {
            let resigned = key().sign(&tenant("acme"), &forged).unwrap();
            let (payload, _) = resigned.rsplit_once('.').unwrap();
            assert_eq!(
                key().verify(&tenant("acme"), &format!("{payload}.{mac}"), 0),
                Err(DecisionError::BadMac),
                "{forged:?}"
            );
        }
        for bad in [
            "", "yes", "approve", "1", "d1.", "d1.abc", "d1.a.b.c", "d2.x.y",
        ] {
            assert_eq!(
                key().verify(&tenant("acme"), bad, 0),
                Err(DecisionError::Malformed),
                "{bad:?}"
            );
        }
        assert_eq!(
            key().verify(&tenant("acme"), &"d1.".repeat(100), 0),
            Err(DecisionError::Malformed)
        );
    }

    #[test]
    fn an_expired_token_is_refused() {
        let s = key().sign(&tenant("acme"), &token(None)).unwrap();
        assert_eq!(
            key().verify(&tenant("acme"), &s, 1000),
            Err(DecisionError::Expired)
        );
    }

    #[test]
    fn the_key_parses_only_as_32_bytes() {
        let b64url = B64.encode([7u8; 32]);
        let std = STANDARD.encode([7u8; 32]);
        assert!(DecisionKey::parse(&b64url).is_ok());
        assert!(DecisionKey::parse(&std).is_ok());
        assert_eq!(
            DecisionKey::parse(&B64.encode([7u8; 16])).unwrap_err(),
            DecisionError::Key
        );
        assert!(DecisionKey::parse("not base64 !").is_err());
        assert!(!format!("{:?}", key()).contains('9'));
    }
}
