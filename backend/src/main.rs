mod cloudflare;
mod config;
mod security;

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use chrono::{Duration as ChronoDuration, Utc};
use cloudflare::CloudflareClient;
use config::Settings;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row, postgres::PgPoolOptions};
use std::{io, path::PathBuf, sync::Arc};
use tokio::time::MissedTickBehavior;
use tower_http::services::ServeDir;
use uuid::Uuid;

#[derive(Clone)]
struct AppState {
    db: PgPool,
    cloudflare: CloudflareClient,
    settings: Settings,
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

struct ApiError {
    status: StatusCode,
    message: &'static str,
}

impl ApiError {
    fn new(status: StatusCode, message: &'static str) -> Self {
        Self { status, message }
    }

    fn database(context: &'static str, error: sqlx::Error) -> Self {
        eprintln!("Database error ({context}): {error}");
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Database request failed")
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ErrorBody {
                error: self.message.to_owned(),
            }),
        )
            .into_response()
    }
}

#[derive(Serialize)]
struct GuestSessionResponse {
    guest_id: Uuid,
    username: String,
    created: bool,
}

#[derive(Deserialize)]
struct UpdateUsernameRequest {
    username: String,
}

#[derive(Serialize)]
struct UsernameResponse {
    username: String,
}

#[derive(Deserialize)]
struct CreateStreamRequest {
    title: String,
    request_id: Uuid,
}

#[derive(Serialize)]
struct PublishCredentials {
    stream_id: Uuid,
    title: String,
    path: String,
    relay_url: String,
    token: String,
    heartbeat_interval_seconds: u64,
}

#[derive(Serialize)]
struct PublicStream {
    stream_id: Uuid,
    title: String,
    username: String,
    path: String,
    created_at: chrono::DateTime<Utc>,
}

#[derive(Serialize)]
struct LeaseResponse {
    status: &'static str,
    lease_expires_at: chrono::DateTime<Utc>,
}

#[derive(Serialize)]
struct SubscribeCredentials {
    relay_url: String,
    token: String,
}

#[derive(Serialize)]
struct StopResponse {
    status: &'static str,
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let settings = Settings::from_environment().unwrap_or_else(|error| {
        eprintln!("Configuration error: {error}");
        std::process::exit(1);
    });
    let db = PgPoolOptions::new()
        .max_connections(5)
        .connect(&settings.database_url)
        .await
        .map_err(io::Error::other)?;
    sqlx::migrate!("./migrations")
        .run(&db)
        .await
        .map_err(io::Error::other)?;
    let cloudflare = CloudflareClient::new(
        settings.cloudflare_api_base.clone(),
        settings.cloudflare_account_id.clone(),
        settings.cloudflare_api_token.clone(),
    )
    .map_err(io::Error::other)?;

    let state = Arc::new(AppState {
        db,
        cloudflare,
        settings,
    });
    tokio::spawn(cleanup_worker(state.clone()));

    let web_dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../webapp/dist");
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/guest/session", post(guest_session))
        .route("/api/guest/username", patch(update_username))
        .route("/api/streams", get(list_streams).post(create_stream))
        .route("/api/streams/{id}/start", post(start_stream))
        .route("/api/streams/{id}/heartbeat", post(stream_heartbeat))
        .route("/api/streams/{id}/subscribe", get(subscribe_credentials))
        .route("/api/streams/{id}", delete(stop_stream))
        .with_state(state)
        .fallback_service(ServeDir::new(web_dist))
        .layer(middleware::map_response(response_headers));

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
    println!("Starting server on port 3000");
    axum::serve(listener, app).await
}

async fn health(State(state): State<Arc<AppState>>) -> Result<&'static str, ApiError> {
    sqlx::query("SELECT 1")
        .execute(&state.db)
        .await
        .map_err(|error| ApiError::database("health", error))?;
    Ok("ok")
}

async fn guest_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(token) = security::session_token_from_headers(&headers) {
        if let Some(guest_id) = find_guest(&state, &token).await? {
            let username =
                sqlx::query_scalar::<_, String>("SELECT username FROM guests WHERE id = $1")
                    .bind(guest_id)
                    .fetch_one(&state.db)
                    .await
                    .map_err(|error| ApiError::database("read guest username", error))?;
            return Ok(Json(GuestSessionResponse {
                guest_id,
                username,
                created: false,
            })
            .into_response());
        }
    }

    let guest_id = Uuid::new_v4();
    let token = security::new_session_token();
    let token_hash = security::hash_session_token(&token);
    let expires_at = Utc::now()
        + ChronoDuration::from_std(state.settings.session_ttl).map_err(|_| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Invalid guest session lifetime",
            )
        })?;
    let mut tx = state
        .db
        .begin()
        .await
        .map_err(|error| ApiError::database("create guest", error))?;
    let mut assigned_username = None;
    for _ in 0..32 {
        let candidate = random_username();
        let inserted = sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO guests (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id",
        )
        .bind(guest_id)
        .bind(&candidate)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| ApiError::database("create guest", error))?;
        if inserted.is_some() {
            assigned_username = Some(candidate);
            break;
        }
    }
    let username = assigned_username.ok_or_else(|| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not assign a unique username",
        )
    })?;
    sqlx::query(
        "INSERT INTO guest_sessions (token_hash, guest_id, expires_at) VALUES ($1, $2, $3)",
    )
    .bind(token_hash)
    .bind(guest_id)
    .bind(expires_at)
    .execute(&mut *tx)
    .await
    .map_err(|error| ApiError::database("create guest session", error))?;
    tx.commit()
        .await
        .map_err(|error| ApiError::database("commit guest session", error))?;

    let cookie = security::session_cookie(
        &token,
        state.settings.session_ttl.as_secs(),
        state.settings.cookie_secure,
    )
    .map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not create the guest session",
        )
    })?;
    let mut response = Json(GuestSessionResponse {
        guest_id,
        username,
        created: true,
    })
    .into_response();
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

fn random_username() -> String {
    const ANIMALS: &[&str] = &[
        "Fox", "Wolf", "Otter", "Panda", "Tiger", "Raven", "Koala", "Badger", "Falcon", "Dolphin",
        "Rabbit", "Lynx", "Penguin", "Coyote", "Gecko", "Turtle", "Hedgehog", "Orca", "Bison",
        "Owl", "Monkey", "Deer", "Ferret", "Dragon", "Bear", "Cat", "Dog", "Shiba", "Hawk", "Seal",
    ];
    const CHARACTERS: &[&str] = &[
        "Pikachu",
        "Naruto",
        "Totoro",
        "Luffy",
        "Goku",
        "Sailor",
        "Doraemon",
        "Chihiro",
        "Tanjiro",
        "Nezuko",
        "Ash",
        "Shinchan",
        "Saitama",
        "SpongeBob",
        "Bugs",
        "Scooby",
        "Finn",
        "Raven",
        "Mabel",
        "Courage",
        "Kirby",
        "Steven",
        "Shrek",
        "Popeye",
        "Garfield",
        "Mickey",
        "Bluey",
        "Aang",
    ];
    let mut rng = rand::thread_rng();
    format!(
        "{}-{}-{:05}",
        ANIMALS[rng.gen_range(0..ANIMALS.len())],
        CHARACTERS[rng.gen_range(0..CHARACTERS.len())],
        rng.gen_range(0..100_000),
    )
}

async fn update_username(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<UpdateUsernameRequest>,
) -> Result<Json<UsernameResponse>, ApiError> {
    let guest_id = require_guest(&state, &headers).await?;
    let username = request.username.trim();
    let valid_length = (3..=32).contains(&username.chars().count());
    let valid_characters = username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-');
    if !valid_length || !valid_characters {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Username must be 3 to 32 characters and use only letters, numbers, hyphens, or underscores",
        ));
    }

    let updated = sqlx::query_scalar::<_, String>(
        "UPDATE guests SET username = $2 WHERE id = $1 RETURNING username",
    )
    .bind(guest_id)
    .bind(username)
    .fetch_one(&state.db)
    .await
    .map_err(|error| {
        let username_taken = error
            .as_database_error()
            .is_some_and(|database_error| database_error.code().as_deref() == Some("23505"));
        if username_taken {
            ApiError::new(StatusCode::CONFLICT, "That username is already in use")
        } else {
            ApiError::database("update guest username", error)
        }
    })?;
    Ok(Json(UsernameResponse { username: updated }))
}

async fn find_guest(state: &AppState, token: &str) -> Result<Option<Uuid>, ApiError> {
    let token_hash = security::hash_session_token(token);
    let guest_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT s.guest_id FROM guest_sessions s JOIN guests g ON g.id = s.guest_id \
         WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND g.status = 'active'",
    )
    .bind(token_hash)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("find guest session", error))?;
    if let Some(guest_id) = guest_id {
        sqlx::query("UPDATE guests SET last_seen_at = NOW() WHERE id = $1")
            .bind(guest_id)
            .execute(&state.db)
            .await
            .map_err(|error| ApiError::database("update guest", error))?;
        Ok(Some(guest_id))
    } else {
        Ok(None)
    }
}

async fn require_guest(state: &AppState, headers: &HeaderMap) -> Result<Uuid, ApiError> {
    let token = security::session_token_from_headers(headers)
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "A guest session is required"))?;
    find_guest(state, &token)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "The guest session has expired"))
}

async fn create_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<CreateStreamRequest>,
) -> Result<Response, ApiError> {
    let owner_id = require_guest(&state, &headers).await?;
    let title = request.title.trim();
    if title.is_empty() || title.chars().count() > 80 {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Stream title must contain 1 to 80 characters",
        ));
    }

    let stream_id = Uuid::new_v4();
    let relay_record_id = Uuid::new_v4();
    let path = stream_path(title, stream_id);
    let mut tx = state
        .db
        .begin()
        .await
        .map_err(|error| ApiError::database("begin stream create", error))?;
    let inserted = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO streams (id, owner_guest_id, create_key, title, path, status) \
         VALUES ($1, $2, $3, $4, $5, 'provisioning') \
         ON CONFLICT (owner_guest_id, create_key) DO NOTHING RETURNING id",
    )
    .bind(stream_id)
    .bind(owner_id)
    .bind(request.request_id)
    .bind(title)
    .bind(&path)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| ApiError::database("create stream record", error))?;

    if inserted.is_none() {
        tx.rollback()
            .await
            .map_err(|error| ApiError::database("rollback duplicate stream", error))?;
        return existing_publish_credentials(&state, owner_id, request.request_id).await;
    }

    sqlx::query(
        "INSERT INTO relays (id, stream_id, relay_url, status) VALUES ($1, $2, $3, 'provisioning')",
    )
    .bind(relay_record_id)
    .bind(stream_id)
    .bind(&state.settings.relay_url)
    .execute(&mut *tx)
    .await
    .map_err(|error| ApiError::database("create relay record", error))?;
    tx.commit()
        .await
        .map_err(|error| ApiError::database("commit stream create", error))?;

    let relay_name = format!("moq-stream-{}", stream_id.simple());
    let relay = match state.cloudflare.create_relay(&relay_name).await {
        Ok(relay) => relay,
        Err(error) => {
            eprintln!("Could not provision relay for stream {stream_id}: {error}");
            mark_stream_failed(&state, stream_id, "Cloudflare relay creation failed").await;
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "Could not create a relay for this stream",
            ));
        }
    };

    let publish_encrypted = match security::encrypt_secret(
        &state.settings.token_encryption_key,
        &relay.publish_token,
    ) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("Could not encrypt relay credentials for stream {stream_id}: {error}");
            if let Err(cleanup_error) = state.cloudflare.delete_relay(&relay.relay_id).await {
                eprintln!(
                    "Could not remove relay after encryption failure for stream {stream_id}: {cleanup_error}"
                );
                record_cleanup_pending(&state, stream_id, &relay.relay_id).await;
            } else {
                mark_stream_failed(&state, stream_id, "Could not store relay credentials").await;
            }
            return Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not store relay credentials",
            ));
        }
    };
    let subscribe_encrypted = match security::encrypt_secret(
        &state.settings.token_encryption_key,
        &relay.subscribe_token,
    ) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("Could not encrypt relay credentials for stream {stream_id}: {error}");
            if let Err(cleanup_error) = state.cloudflare.delete_relay(&relay.relay_id).await {
                eprintln!(
                    "Could not remove relay after encryption failure for stream {stream_id}: {cleanup_error}"
                );
                record_cleanup_pending(&state, stream_id, &relay.relay_id).await;
            } else {
                mark_stream_failed(&state, stream_id, "Could not store relay credentials").await;
            }
            return Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not store relay credentials",
            ));
        }
    };

    let save_result = async {
        let mut tx = state.db.begin().await?;
        sqlx::query(
            "UPDATE relays SET cloudflare_relay_id = $1, publish_token_jti = $2, subscribe_token_jti = $3, \
             publish_token_ciphertext = $4, subscribe_token_ciphertext = $5, status = 'ready', updated_at = NOW() \
             WHERE stream_id = $6 AND status = 'provisioning'",
        )
        .bind(&relay.relay_id)
        .bind(&relay.publish_jti)
        .bind(&relay.subscribe_jti)
        .bind(&publish_encrypted)
        .bind(&subscribe_encrypted)
        .bind(stream_id)
        .execute(&mut *tx)
        .await?;
        let stream_updated = sqlx::query(
            "UPDATE streams SET status = 'ready', updated_at = NOW() WHERE id = $1 AND status = 'provisioning'",
        )
        .bind(stream_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if stream_updated != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
        tx.commit().await
    }
    .await;

    if let Err(error) = save_result {
        eprintln!("Could not save relay for stream {stream_id}: {error}");
        if let Err(cleanup_error) = state.cloudflare.delete_relay(&relay.relay_id).await {
            eprintln!("Could not remove orphan relay for stream {stream_id}: {cleanup_error}");
            record_cleanup_pending(&state, stream_id, &relay.relay_id).await;
        } else {
            mark_stream_failed(&state, stream_id, "Could not store relay details").await;
        }
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not store relay details",
        ));
    }

    Ok(publish_response(
        stream_id,
        title.to_owned(),
        path,
        state.settings.relay_url.clone(),
        relay.publish_token,
        state.settings.heartbeat_interval.as_secs(),
    ))
}

fn stream_path(title: &str, id: Uuid) -> String {
    let mut slug = String::new();
    let mut previous_dash = false;
    for character in title.chars().flat_map(char::to_lowercase) {
        if character.is_ascii_alphanumeric() {
            slug.push(character);
            previous_dash = false;
        } else if !previous_dash && !slug.is_empty() {
            slug.push('-');
            previous_dash = true;
        }
        if slug.len() >= 36 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "stream" } else { slug };
    format!("live/{slug}-{}.hang", &id.simple().to_string()[..8])
}

async fn existing_publish_credentials(
    state: &AppState,
    owner_id: Uuid,
    request_id: Uuid,
) -> Result<Response, ApiError> {
    let row = sqlx::query(
        "SELECT s.id, s.title, s.path, s.status AS stream_status, r.relay_url, r.publish_token_ciphertext \
         FROM streams s JOIN relays r ON r.stream_id = s.id \
         WHERE s.owner_guest_id = $1 AND s.create_key = $2",
    )
    .bind(owner_id)
    .bind(request_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("find idempotent stream", error))?
    .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "This stream request is still being processed"))?;
    let stream_status: String = row.get("stream_status");
    if stream_status != "ready" && stream_status != "live" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "This stream request is not ready",
        ));
    }
    let encrypted: Vec<u8> = row
        .try_get("publish_token_ciphertext")
        .map_err(|error| ApiError::database("read publish token", error))?;
    let token = security::decrypt_secret(&state.settings.token_encryption_key, &encrypted)
        .map_err(|error| {
            eprintln!("Could not decrypt publish credentials: {error}");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read stream credentials",
            )
        })?;
    Ok(publish_response(
        row.get("id"),
        row.get("title"),
        row.get("path"),
        row.get("relay_url"),
        token,
        state.settings.heartbeat_interval.as_secs(),
    ))
}

fn publish_response(
    stream_id: Uuid,
    title: String,
    path: String,
    relay_url: String,
    token: String,
    heartbeat_interval_seconds: u64,
) -> Response {
    Json(PublishCredentials {
        stream_id,
        title,
        path,
        relay_url,
        token,
        heartbeat_interval_seconds,
    })
    .into_response()
}

async fn mark_stream_failed(state: &AppState, stream_id: Uuid, reason: &str) {
    let _ = sqlx::query("UPDATE streams SET status = 'failed', ended_at = NOW(), ended_reason = $2, updated_at = NOW() WHERE id = $1")
        .bind(stream_id)
        .bind(reason)
        .execute(&state.db)
        .await;
    let _ = sqlx::query("UPDATE relays SET status = 'failed', last_error = $2, updated_at = NOW() WHERE stream_id = $1 AND cloudflare_relay_id IS NULL")
        .bind(stream_id)
        .bind(reason)
        .execute(&state.db)
        .await;
}

async fn record_cleanup_pending(state: &AppState, stream_id: Uuid, cloudflare_relay_id: &str) {
    let result = async {
        let mut tx = state.db.begin().await?;
        sqlx::query("UPDATE streams SET status = 'ending', ended_at = COALESCE(ended_at, NOW()), ended_reason = 'provisioning_failed', updated_at = NOW() WHERE id = $1")
            .bind(stream_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE relays SET cloudflare_relay_id = $2, status = 'cleanup_pending', last_error = 'Cloudflare cleanup required', updated_at = NOW() WHERE stream_id = $1")
            .bind(stream_id)
            .bind(cloudflare_relay_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }
    .await;
    if let Err(error) = result {
        eprintln!("Could not record relay cleanup for stream {stream_id}: {error}");
    }
}

async fn list_streams(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<PublicStream>>, ApiError> {
    let rows = sqlx::query(
        "SELECT s.id, s.title, s.path, s.created_at, g.username FROM streams s \
         JOIN guests g ON g.id = s.owner_guest_id \
         WHERE s.status = 'live' ORDER BY s.created_at DESC",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|error| ApiError::database("list streams", error))?;
    let streams = rows
        .into_iter()
        .map(|row| PublicStream {
            stream_id: row.get("id"),
            title: row.get("title"),
            username: row.get("username"),
            path: row.get("path"),
            created_at: row.get("created_at"),
        })
        .collect();
    Ok(Json(streams))
}

async fn start_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
) -> Result<Json<LeaseResponse>, ApiError> {
    let owner_id = require_guest(&state, &headers).await?;
    let lease_expires_at = Utc::now()
        + ChronoDuration::from_std(state.settings.publisher_lease).map_err(|_| {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Invalid publisher lease")
        })?;
    let row = sqlx::query(
        "UPDATE streams SET status = 'live', started_at = COALESCE(started_at, NOW()), \
         publisher_lease_expires_at = $1, updated_at = NOW() \
         WHERE id = $2 AND owner_guest_id = $3 AND status IN ('ready', 'live') RETURNING id",
    )
    .bind(lease_expires_at)
    .bind(stream_id)
    .bind(owner_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("start stream", error))?;
    if row.is_none() {
        return Err(stream_owner_or_state_error(&state, stream_id, owner_id).await?);
    }
    Ok(Json(LeaseResponse {
        status: "live",
        lease_expires_at,
    }))
}

async fn stream_heartbeat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
) -> Result<Json<LeaseResponse>, ApiError> {
    let owner_id = require_guest(&state, &headers).await?;
    let lease_expires_at = Utc::now()
        + ChronoDuration::from_std(state.settings.publisher_lease).map_err(|_| {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "Invalid publisher lease")
        })?;
    let row = sqlx::query(
        "UPDATE streams SET publisher_lease_expires_at = $1, updated_at = NOW() \
         WHERE id = $2 AND owner_guest_id = $3 AND status = 'live' \
         AND publisher_lease_expires_at > NOW() RETURNING id",
    )
    .bind(lease_expires_at)
    .bind(stream_id)
    .bind(owner_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("heartbeat stream", error))?;
    if row.is_none() {
        return Err(stream_owner_or_state_error(&state, stream_id, owner_id).await?);
    }
    Ok(Json(LeaseResponse {
        status: "live",
        lease_expires_at,
    }))
}

async fn stream_owner_or_state_error(
    state: &AppState,
    stream_id: Uuid,
    owner_id: Uuid,
) -> Result<ApiError, ApiError> {
    let row = sqlx::query("SELECT owner_guest_id, status FROM streams WHERE id = $1")
        .bind(stream_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|error| ApiError::database("check stream state", error))?;
    let Some(row) = row else {
        return Ok(ApiError::new(StatusCode::NOT_FOUND, "Stream not found"));
    };
    let owner: Uuid = row.get("owner_guest_id");
    if owner != owner_id {
        return Ok(ApiError::new(
            StatusCode::FORBIDDEN,
            "Only the stream owner can publish",
        ));
    }
    Ok(ApiError::new(
        StatusCode::CONFLICT,
        "The stream is not active",
    ))
}

async fn subscribe_credentials(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
) -> Result<Response, ApiError> {
    let _guest_id = require_guest(&state, &headers).await?;
    let row = sqlx::query(
        "SELECT r.relay_url, r.subscribe_token_ciphertext FROM streams s \
         JOIN relays r ON r.stream_id = s.id \
         WHERE s.id = $1 AND s.status = 'live' AND r.status = 'ready'",
    )
    .bind(stream_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("get subscribe credentials", error))?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Live stream not found"))?;
    let encrypted: Vec<u8> = row
        .try_get("subscribe_token_ciphertext")
        .map_err(|error| ApiError::database("read subscribe token", error))?;
    let token = security::decrypt_secret(&state.settings.token_encryption_key, &encrypted)
        .map_err(|error| {
            eprintln!("Could not decrypt subscribe credentials: {error}");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read stream credentials",
            )
        })?;
    Ok(Json(SubscribeCredentials {
        relay_url: row.get("relay_url"),
        token,
    })
    .into_response())
}

async fn stop_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
) -> Result<Response, ApiError> {
    let owner_id = require_guest(&state, &headers).await?;
    let row = sqlx::query(
        "UPDATE streams SET status = 'ending', publisher_lease_expires_at = NULL, \
         ended_at = COALESCE(ended_at, NOW()), ended_reason = COALESCE(ended_reason, 'owner_stop'), updated_at = NOW() \
         WHERE id = $1 AND owner_guest_id = $2 AND status IN ('provisioning', 'ready', 'live', 'ending', 'failed') \
         RETURNING id",
    )
    .bind(stream_id)
    .bind(owner_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("stop stream", error))?;
    if row.is_none() {
        let status = stream_owner_or_state_error(&state, stream_id, owner_id).await?;
        if status.status != StatusCode::CONFLICT {
            return Err(status);
        }
        let stream_status: Option<String> =
            sqlx::query_scalar("SELECT status FROM streams WHERE id = $1 AND owner_guest_id = $2")
                .bind(stream_id)
                .bind(owner_id)
                .fetch_optional(&state.db)
                .await
                .map_err(|error| ApiError::database("check stopped stream", error))?;
        if stream_status.as_deref() == Some("ended") {
            return Ok(Json(StopResponse { status: "ended" }).into_response());
        }
        return Err(status);
    }

    match cleanup_stream(&state, stream_id).await {
        Ok(true) => Ok(Json(StopResponse { status: "ended" }).into_response()),
        Ok(false) | Err(_) => Ok((
            StatusCode::ACCEPTED,
            Json(StopResponse { status: "ending" }),
        )
            .into_response()),
    }
}

async fn cleanup_stream(state: &AppState, stream_id: Uuid) -> Result<bool, String> {
    let relay = sqlx::query("SELECT cloudflare_relay_id, status FROM relays WHERE stream_id = $1")
        .bind(stream_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| "Could not read relay state".to_owned())?;
    let Some(relay) = relay else {
        sqlx::query("UPDATE streams SET status = 'ended', publisher_lease_expires_at = NULL, ended_at = COALESCE(ended_at, NOW()), updated_at = NOW() WHERE id = $1 AND status = 'ending'")
            .bind(stream_id)
            .execute(&state.db)
            .await
            .map_err(|_| "Could not finish stream cleanup".to_owned())?;
        return Ok(true);
    };
    let relay_status: String = relay.get("status");
    let cloudflare_id: Option<String> = relay.get("cloudflare_relay_id");
    if relay_status == "deleted" {
        mark_stream_ended(state, stream_id).await?;
        return Ok(true);
    }
    let Some(cloudflare_id) = cloudflare_id else {
        sqlx::query("UPDATE relays SET status = 'deleted', publish_token_ciphertext = NULL, subscribe_token_ciphertext = NULL, deleted_at = NOW(), updated_at = NOW() WHERE stream_id = $1")
            .bind(stream_id)
            .execute(&state.db)
            .await
            .map_err(|_| "Could not finish relay cleanup".to_owned())?;
        mark_stream_ended(state, stream_id).await?;
        return Ok(true);
    };

    let claimed = sqlx::query_scalar::<_, String>(
        "UPDATE relays SET status = 'deleting', updated_at = NOW() WHERE stream_id = $1 \
         AND (status IN ('ready', 'cleanup_pending') OR (status = 'deleting' AND updated_at < NOW() - INTERVAL '60 seconds')) \
         RETURNING cloudflare_relay_id",
    )
    .bind(stream_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|_| "Could not claim relay cleanup".to_owned())?;
    let Some(claimed_id) = claimed else {
        return Ok(false);
    };
    let relay_id = if claimed_id.is_empty() {
        cloudflare_id
    } else {
        claimed_id
    };

    match state.cloudflare.delete_relay(&relay_id).await {
        Ok(()) => {
            sqlx::query(
                "UPDATE relays SET status = 'deleted', publish_token_ciphertext = NULL, subscribe_token_ciphertext = NULL, \
                 last_error = NULL, deleted_at = NOW(), updated_at = NOW() WHERE stream_id = $1",
            )
            .bind(stream_id)
            .execute(&state.db)
            .await
            .map_err(|_| "Could not save relay cleanup".to_owned())?;
            mark_stream_ended(state, stream_id).await?;
            Ok(true)
        }
        Err(error) => {
            eprintln!("Could not delete Cloudflare relay for stream {stream_id}: {error}");
            sqlx::query("UPDATE relays SET status = 'cleanup_pending', last_error = 'Cloudflare deletion failed', updated_at = NOW() WHERE stream_id = $1")
                .bind(stream_id)
                .execute(&state.db)
                .await
                .map_err(|_| "Could not save relay cleanup status".to_owned())?;
            Err(error)
        }
    }
}

async fn mark_stream_ended(state: &AppState, stream_id: Uuid) -> Result<(), String> {
    sqlx::query(
        "UPDATE streams SET status = 'ended', publisher_lease_expires_at = NULL, \
         ended_at = COALESCE(ended_at, NOW()), updated_at = NOW() WHERE id = $1 AND status = 'ending'",
    )
    .bind(stream_id)
    .execute(&state.db)
    .await
    .map_err(|_| "Could not mark stream ended".to_owned())?;
    Ok(())
}

async fn cleanup_worker(state: Arc<AppState>) {
    let mut interval = tokio::time::interval(state.settings.cleanup_interval);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        if let Err(error) = expire_publishers(&state).await {
            eprintln!("Publisher lease cleanup failed: {error}");
        }
        if let Err(error) = retry_relay_cleanup(&state).await {
            eprintln!("Relay cleanup retry failed: {error}");
        }
    }
}

async fn expire_publishers(state: &AppState) -> Result<(), sqlx::Error> {
    let ids = sqlx::query_scalar::<_, Uuid>(
        "WITH expired AS ( \
           SELECT id FROM streams WHERE status = 'live' AND publisher_lease_expires_at <= NOW() \
           ORDER BY publisher_lease_expires_at FOR UPDATE SKIP LOCKED LIMIT 50 \
         ) \
         UPDATE streams s SET status = 'ending', publisher_lease_expires_at = NULL, \
           ended_at = COALESCE(s.ended_at, NOW()), ended_reason = 'publisher_timeout', updated_at = NOW() \
         FROM expired WHERE s.id = expired.id RETURNING s.id",
    )
    .fetch_all(&state.db)
    .await?;
    for id in ids {
        if let Err(error) = cleanup_stream(state, id).await {
            eprintln!("Could not clean up abandoned stream {id}: {error}");
        }
    }
    Ok(())
}

async fn retry_relay_cleanup(state: &AppState) -> Result<(), sqlx::Error> {
    let ids = sqlx::query_scalar::<_, Uuid>(
        "SELECT s.id FROM streams s LEFT JOIN relays r ON r.stream_id = s.id \
         WHERE s.status = 'ending' AND (r.id IS NULL OR r.status IN ('ready', 'cleanup_pending') \
           OR (r.status = 'deleting' AND r.updated_at < NOW() - INTERVAL '60 seconds')) \
         ORDER BY s.ended_at NULLS FIRST LIMIT 50",
    )
    .fetch_all(&state.db)
    .await?;
    for id in ids {
        if let Err(error) = cleanup_stream(state, id).await {
            eprintln!("Could not retry relay cleanup for stream {id}: {error}");
        }
    }
    Ok(())
}

async fn cross_origin_isolation_headers(mut response: Response) -> Response {
    response.headers_mut().insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    response.headers_mut().insert(
        "cross-origin-embedder-policy",
        HeaderValue::from_static("require-corp"),
    );
    response
}

async fn response_headers(response: Response) -> Response {
    let mut response = cross_origin_isolation_headers(response).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
