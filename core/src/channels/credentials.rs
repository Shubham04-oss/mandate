//! Provider tokens, behind a narrow interface the token-vault work replaces: the Secrets Manager
//! store, an in-memory one for tests, and `channel-cleanup`, which revokes and deletes a removed
//! installation's token.
use super::{ChannelError, ChannelKind};
use crate::events::{Envelope, Event, Handler, HandlerError};
use crate::ids::TenantId;
use crate::store::{StoreError, Tx};
use async_trait::async_trait;
use aws_sdk_secretsmanager::error::ProvideErrorMetadata;
use aws_sdk_secretsmanager::operation::create_secret::builders::CreateSecretFluentBuilder;
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use subtle::ConstantTimeEq;
use uuid::Uuid;

/// Provider tokens. A narrow interface on purpose: the vault work replaces the implementation.
#[async_trait]
pub trait CredentialStore: Send + Sync {
    async fn put(&self, key: &CredentialKey, secret: &Secret) -> Result<(), CredentialError>;
    async fn get(&self, key: &CredentialKey) -> Result<Secret, CredentialError>;
    async fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError>;
}

/// Built from ids only (`<prefix><tenant>/<installation>`), never from input.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CredentialKey {
    pub tenant: TenantId,
    pub installation: Uuid,
}

impl CredentialKey {
    /// `<tenant>/<installation>`: what `channel_installations.credential_ref` records.
    pub fn reference(&self) -> String {
        format!("{}/{}", self.tenant, self.installation)
    }
}

/// Debug and Display print `[redacted]`.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: String) -> Self {
        Secret(s)
    }

    /// The token itself, only for the provider call that needs it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

// ponytail: Secrets Manager behind CredentialStore until the token-vault design lands.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CredentialError {
    #[error("no credential stored for this installation")]
    NotFound,
    #[error("credential store unavailable")]
    Unavailable,
}

/// AWS Secrets Manager, under `MANDATE_CREDENTIAL_PREFIX` and encrypted with
/// `MANDATE_CREDENTIAL_KMS_KEY` (IAM refuses any other key).
pub struct SecretsManagerStore {
    client: aws_sdk_secretsmanager::Client,
    prefix: String,
    kms_key: String,
}

impl SecretsManagerStore {
    pub fn new(aws: &aws_config::SdkConfig, prefix: String, kms_key: String) -> Self {
        SecretsManagerStore {
            client: aws_sdk_secretsmanager::Client::new(aws),
            prefix,
            kms_key,
        }
    }

    fn name(&self, key: &CredentialKey) -> String {
        format!("{}{}", self.prefix, key.reference())
    }

    /// The create call, with the environment's key: built apart so a test can read it.
    pub fn create_request(
        &self,
        key: &CredentialKey,
        secret: &Secret,
    ) -> CreateSecretFluentBuilder {
        self.client
            .create_secret()
            .name(self.name(key))
            .kms_key_id(&self.kms_key)
            .secret_string(secret.expose())
    }
}

/// Logs the service's error code only: an SDK error's text can echo the request.
fn unavailable<E: ProvideErrorMetadata>(e: &E) -> CredentialError {
    tracing::warn!(code = ?e.code(), "secrets manager call failed");
    CredentialError::Unavailable
}

#[async_trait]
impl CredentialStore for SecretsManagerStore {
    async fn put(&self, key: &CredentialKey, secret: &Secret) -> Result<(), CredentialError> {
        match self.create_request(key, secret).send().await {
            Ok(_) => Ok(()),
            Err(e)
                if e.as_service_error()
                    .is_some_and(|s| s.is_resource_exists_exception()) =>
            {
                self.client
                    .put_secret_value()
                    .secret_id(self.name(key))
                    .secret_string(secret.expose())
                    .send()
                    .await
                    .map(drop)
                    .map_err(|e| unavailable(&e))
            }
            Err(e) => Err(unavailable(&e)),
        }
    }

    async fn get(&self, key: &CredentialKey) -> Result<Secret, CredentialError> {
        let out = self
            .client
            .get_secret_value()
            .secret_id(self.name(key))
            .send()
            .await;
        match out {
            Ok(o) => o
                .secret_string()
                .map(|s| Secret::new(s.to_owned()))
                .ok_or(CredentialError::NotFound),
            Err(e)
                if e.as_service_error()
                    .is_some_and(|s| s.is_resource_not_found_exception()) =>
            {
                Err(CredentialError::NotFound)
            }
            Err(e) => Err(unavailable(&e)),
        }
    }

    async fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        // The token is revoked first, so a recovery window would only keep a dead token around.
        let out = self
            .client
            .delete_secret()
            .secret_id(self.name(key))
            .force_delete_without_recovery(true)
            .send()
            .await;
        match out {
            Ok(_) => Ok(()),
            Err(e)
                if e.as_service_error()
                    .is_some_and(|s| s.is_resource_not_found_exception()) =>
            {
                Ok(())
            }
            Err(e) => Err(unavailable(&e)),
        }
    }
}

/// In memory, for tests and local runs without AWS.
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<CredentialKey, Secret>>);

impl MemoryStore {
    fn map(&self) -> MutexGuard<'_, HashMap<CredentialKey, Secret>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn contains(&self, key: &CredentialKey) -> bool {
        self.map().contains_key(key)
    }
}

#[async_trait]
impl CredentialStore for MemoryStore {
    async fn put(&self, key: &CredentialKey, secret: &Secret) -> Result<(), CredentialError> {
        self.map().insert(key.clone(), secret.clone());
        Ok(())
    }

    async fn get(&self, key: &CredentialKey) -> Result<Secret, CredentialError> {
        self.map()
            .get(key)
            .cloned()
            .ok_or(CredentialError::NotFound)
    }

    async fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        self.map().remove(key);
        Ok(())
    }
}

/// Revokes a provider token at the provider; one per channel kind that holds one.
#[async_trait]
pub trait Revoke: Send + Sync {
    fn kind(&self) -> ChannelKind;
    async fn revoke(&self, token: &Secret) -> Result<(), ChannelError>;
}

/// `channel-cleanup`: on `channel.removed.v1`, revokes the installation's token and deletes its
/// secret. Access already ended in the removal's transaction; this tidies the provider side, and
/// every step is safe to repeat.
pub struct Cleanup {
    pub creds: Arc<dyn CredentialStore>,
    pub revokers: Vec<Arc<dyn Revoke>>,
}

#[async_trait]
impl Handler for Cleanup {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        let Ok(Event::ChannelRemoved { installation, .. }) = Event::from_envelope(env) else {
            return Ok(());
        };
        let row: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "select kind, credential_ref, external_id from channel_installations \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(installation)
        .fetch_optional(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let Some((kind, Some(_), external)) = row else {
            return Ok(());
        };
        let key = CredentialKey {
            tenant: env.tenant.clone(),
            installation,
        };
        let retry = |what: &str| HandlerError::Retry(format!("channel cleanup: {what}"));
        match self.creds.get(&key).await {
            Ok(token) => {
                let held = self
                    .held_by_reinstall(tx, &kind, external.as_deref(), &token)
                    .await?;
                if let Some(r) = self.revokers.iter().find(|r| r.kind().as_str() == kind)
                    && !held
                {
                    r.revoke(&token).await.map_err(|_| retry("revoke failed"))?;
                }
            }
            Err(CredentialError::NotFound) => {}
            Err(CredentialError::Unavailable) => return Err(retry("store unavailable")),
        }
        self.creds
            .delete(&key)
            .await
            .map_err(|_| retry("delete failed"))?;
        sqlx::query(
            "update channel_installations set credential_ref = null \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(installation)
        .execute(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        Ok(())
    }
}

impl Cleanup {
    /// True when a live installation of the same workspace holds this very token: Slack can hand a
    /// reinstall the removed one's token, and revoking it would cut the reinstall off.
    // ponytail: a reinstall landing between this check and the revoke still loses its token.
    async fn held_by_reinstall(
        &self,
        tx: &mut Tx,
        kind: &str,
        external: Option<&str>,
        token: &Secret,
    ) -> Result<bool, HandlerError> {
        let Some(external) = external else {
            return Ok(false);
        };
        // Routes are global and only live installations have one (removal deletes it).
        let live: Option<(String, Uuid)> = sqlx::query_as(
            "select tenant_id, installation from channel_installation_routes \
             where kind = $1 and external_id = $2",
        )
        .bind(kind)
        .bind(external)
        .fetch_optional(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let Some((tenant, installation)) = live else {
            return Ok(false);
        };
        let Ok(tenant) = TenantId::parse(&tenant) else {
            return Ok(false);
        };
        let key = CredentialKey {
            tenant,
            installation,
        };
        match self.creds.get(&key).await {
            Ok(held) => Ok(bool::from(
                held.expose().as_bytes().ct_eq(token.expose().as_bytes()),
            )),
            Err(CredentialError::NotFound) => Ok(false),
            Err(CredentialError::Unavailable) => Err(HandlerError::Retry(
                "channel cleanup: store unavailable".into(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_never_prints() {
        let s = Secret::new("xoxb-real-token".into());
        assert_eq!(format!("{s:?} {s}"), "[redacted] [redacted]");
        assert_eq!(s.expose(), "xoxb-real-token");
    }

    #[tokio::test]
    async fn secrets_are_created_under_the_prefix_with_the_environments_kms_key() {
        let aws = aws_config::SdkConfig::builder()
            .behavior_version(aws_config::BehaviorVersion::latest())
            .region(aws_config::Region::new("ap-south-1"))
            .build();
        let store = SecretsManagerStore::new(
            &aws,
            "mandate-dev/channels/".into(),
            "arn:aws:kms:ap-south-1:1:key/k".into(),
        );
        let key = CredentialKey {
            tenant: TenantId::parse("acme").unwrap(),
            installation: Uuid::nil(),
        };
        let req = store.create_request(&key, &Secret::new("xoxb-1".into()));
        let input = req.as_input();
        assert_eq!(
            input.get_kms_key_id().as_deref(),
            Some("arn:aws:kms:ap-south-1:1:key/k")
        );
        assert_eq!(
            input.get_name().as_deref(),
            Some("mandate-dev/channels/acme/00000000-0000-0000-0000-000000000000")
        );
    }
}
