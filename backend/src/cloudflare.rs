use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};

#[derive(Clone)]
pub struct CloudflareClient {
    client: Client,
    api_base: String,
    account_id: String,
    api_token: String,
}

pub struct CreatedRelay {
    pub relay_id: String,
    pub publish_token: String,
    pub subscribe_token: String,
    pub publish_jti: String,
    pub subscribe_jti: String,
}

#[derive(Serialize)]
struct CreateRelayRequest<'a> {
    name: &'a str,
}

#[derive(Deserialize)]
struct CloudflareEnvelope<T> {
    success: bool,
    result: Option<T>,
}

#[derive(Deserialize)]
struct RelayResult {
    uid: String,
    #[serde(default)]
    issuers: Vec<Issuer>,
}

#[derive(Deserialize)]
struct Issuer {
    #[serde(default)]
    cloudflare_tokens: Vec<CloudflareToken>,
}

#[derive(Deserialize)]
struct CloudflareToken {
    #[serde(default)]
    operations: Vec<String>,
    jti: Option<String>,
    secret: Option<String>,
}

impl CloudflareClient {
    pub fn new(api_base: String, account_id: String, api_token: String) -> Result<Self, String> {
        let client = Client::builder()
            .user_agent("moq-stream-backend/0.1")
            .build()
            .map_err(|_| "Could not create the Cloudflare API client".to_owned())?;
        Ok(Self {
            client,
            api_base,
            account_id,
            api_token,
        })
    }

    pub async fn create_relay(&self, name: &str) -> Result<CreatedRelay, String> {
        let url = format!("{}/accounts/{}/moq/relays", self.api_base, self.account_id);
        let response = self
            .client
            .post(url)
            .bearer_auth(&self.api_token)
            .json(&CreateRelayRequest { name })
            .send()
            .await
            .map_err(|_| "Could not reach the Cloudflare MoQ API".to_owned())?;
        if !response.status().is_success() {
            return Err(format!(
                "Cloudflare relay creation failed with status {}",
                response.status()
            ));
        }

        let envelope: CloudflareEnvelope<RelayResult> = response
            .json()
            .await
            .map_err(|_| "Cloudflare returned an invalid relay response".to_owned())?;
        if !envelope.success {
            return Err("Cloudflare rejected relay creation".to_owned());
        }
        let relay = envelope
            .result
            .ok_or_else(|| "Cloudflare did not return the new relay".to_owned())?;
        let tokens: Vec<CloudflareToken> = relay
            .issuers
            .into_iter()
            .flat_map(|issuer| issuer.cloudflare_tokens)
            .collect();
        let parsed =
            (|| {
                let publish = tokens
                    .iter()
                    .find(|token| {
                        token
                            .operations
                            .iter()
                            .any(|operation| operation == "publish")
                            && token
                                .operations
                                .iter()
                                .any(|operation| operation == "subscribe")
                    })
                    .ok_or_else(|| "Cloudflare did not return a publish token".to_owned())?;
                let subscribe = tokens
                    .iter()
                    .find(|token| {
                        token
                            .operations
                            .iter()
                            .any(|operation| operation == "subscribe")
                            && !token
                                .operations
                                .iter()
                                .any(|operation| operation == "publish")
                    })
                    .ok_or_else(|| "Cloudflare did not return a subscribe-only token".to_owned())?;
                Ok::<CreatedRelay, String>(CreatedRelay {
                    relay_id: relay.uid.clone(),
                    publish_token: publish.secret.clone().ok_or_else(|| {
                        "Cloudflare did not return the publish token secret".to_owned()
                    })?,
                    subscribe_token: subscribe.secret.clone().ok_or_else(|| {
                        "Cloudflare did not return the subscribe token secret".to_owned()
                    })?,
                    publish_jti: publish.jti.clone().ok_or_else(|| {
                        "Cloudflare did not return the publish token ID".to_owned()
                    })?,
                    subscribe_jti: subscribe.jti.clone().ok_or_else(|| {
                        "Cloudflare did not return the subscribe token ID".to_owned()
                    })?,
                })
            })();
        if parsed.is_err() {
            if let Err(error) = self.delete_relay(&relay.uid).await {
                eprintln!(
                    "Could not remove relay with invalid tokens {}: {error}",
                    relay.uid
                );
            }
        }
        parsed
    }

    pub async fn delete_relay(&self, relay_id: &str) -> Result<(), String> {
        let url = format!(
            "{}/accounts/{}/moq/relays/{}",
            self.api_base, self.account_id, relay_id
        );
        let response = self
            .client
            .delete(url)
            .bearer_auth(&self.api_token)
            .send()
            .await
            .map_err(|_| "Could not reach the Cloudflare MoQ API".to_owned())?;
        if response.status() == StatusCode::NOT_FOUND || response.status().is_success() {
            return Ok(());
        }
        Err(format!(
            "Cloudflare relay deletion failed with status {}",
            response.status()
        ))
    }
}
