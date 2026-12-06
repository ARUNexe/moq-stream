use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    app::ApiError,
    cleanup::{cleanup_stream, mark_stream_failed, record_cleanup_pending},
    guest::require_guest,
    security,
    state::AppState,
};

#[derive(Deserialize)]
pub(crate) struct CreateStreamRequest {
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
pub(crate) struct PublicStream {
    stream_id: Uuid,
    title: String,
    username: String,
    path: String,
    created_at: chrono::DateTime<Utc>,
    thumbnail_updated_at: Option<chrono::DateTime<Utc>>,
    viewer_count: i64,
}

#[derive(Deserialize)]
pub(crate) struct ViewerSessionRequest {
    session_id: Uuid,
}

#[derive(Serialize)]
pub(crate) struct LeaseResponse {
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
pub(crate) async fn create_stream(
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

    // Reserve stream capacity across all app instances while checking and inserting.
    sqlx::query("SELECT pg_advisory_xact_lock(724193850126)")
        .execute(&mut *tx)
        .await
        .map_err(|error| ApiError::database("lock stream capacity", error))?;

    let existing = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM streams WHERE owner_guest_id = $1 AND create_key = $2",
    )
    .bind(owner_id)
    .bind(request.request_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| ApiError::database("check duplicate stream create", error))?;
    if existing.is_some() {
        tx.rollback()
            .await
            .map_err(|error| ApiError::database("rollback duplicate stream", error))?;
        return existing_publish_credentials(&state, owner_id, request.request_id).await;
    }

    let active_relays = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM relays WHERE status IN ('provisioning', 'ready', 'deleting', 'cleanup_pending')",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| ApiError::database("count active relays", error))?;
    if active_relays >= state.settings.max_live_streams {
        tx.rollback()
            .await
            .map_err(|error| ApiError::database("rollback stream at capacity", error))?;
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "The maximum number of active relays has been reached",
        ));
    }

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

pub(crate) async fn list_streams(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<PublicStream>>, ApiError> {
    let rows = sqlx::query(
        "SELECT s.id, s.title, s.path, s.created_at, s.thumbnail_updated_at, g.username, \
         (SELECT COUNT(*) FROM viewer_sessions v WHERE v.stream_id = s.id \
          AND v.last_seen_at > NOW() - INTERVAL '45 seconds') AS viewer_count FROM streams s \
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
            thumbnail_updated_at: row.get("thumbnail_updated_at"),
            viewer_count: row.get("viewer_count"),
        })
        .collect();
    Ok(Json(streams))
}

pub(crate) async fn viewer_heartbeat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
    Json(request): Json<ViewerSessionRequest>,
) -> Result<StatusCode, ApiError> {
    let _guest_id = require_guest(&state, &headers).await?;
    let rows = sqlx::query(
        "INSERT INTO viewer_sessions (stream_id, session_id, last_seen_at) \
         SELECT id, $2, NOW() FROM streams WHERE id = $1 AND status = 'live' \
         ON CONFLICT (stream_id, session_id) DO UPDATE SET last_seen_at = NOW()",
    )
    .bind(stream_id)
    .bind(request.session_id)
    .execute(&state.db)
    .await
    .map_err(|error| ApiError::database("record viewer heartbeat", error))?
    .rows_affected();
    if rows == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Live stream not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn viewer_leave(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
    Json(request): Json<ViewerSessionRequest>,
) -> Result<StatusCode, ApiError> {
    let _guest_id = require_guest(&state, &headers).await?;
    sqlx::query("DELETE FROM viewer_sessions WHERE stream_id = $1 AND session_id = $2")
        .bind(stream_id)
        .bind(request.session_id)
        .execute(&state.db)
        .await
        .map_err(|error| ApiError::database("remove viewer session", error))?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn put_thumbnail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(stream_id): Path<Uuid>,
    image: Bytes,
) -> Result<Json<chrono::DateTime<Utc>>, ApiError> {
    let owner_id = require_guest(&state, &headers).await?;
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        != Some("image/jpeg")
    {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Thumbnail must be a JPEG image",
        ));
    }
    if image.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Thumbnail must not be empty",
        ));
    }
    if image.len() > 512 * 1024 {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Thumbnail must not exceed 512 KiB",
        ));
    }
    if !image.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Thumbnail data is not a valid JPEG",
        ));
    }

    let updated_at = sqlx::query_scalar::<_, chrono::DateTime<Utc>>(
        "UPDATE streams SET thumbnail = $1, thumbnail_updated_at = NOW(), updated_at = NOW() \
         WHERE id = $2 AND owner_guest_id = $3 AND status = 'live' \
         AND publisher_lease_expires_at > NOW() RETURNING thumbnail_updated_at",
    )
    .bind(image.as_ref())
    .bind(stream_id)
    .bind(owner_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::database("save stream thumbnail", error))?;
    let Some(updated_at) = updated_at else {
        return Err(stream_owner_or_state_error(&state, stream_id, owner_id).await?);
    };
    Ok(Json(updated_at))
}

pub(crate) async fn get_thumbnail(
    State(state): State<Arc<AppState>>,
    Path(stream_id): Path<Uuid>,
) -> Result<Response, ApiError> {
    let image =
        sqlx::query_scalar::<_, Option<Vec<u8>>>("SELECT thumbnail FROM streams WHERE id = $1")
            .bind(stream_id)
            .fetch_optional(&state.db)
            .await
            .map_err(|error| ApiError::database("get stream thumbnail", error))?
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Stream not found"))?;
    let image = image.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Thumbnail not found"))?;
    Ok((
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/jpeg")],
        image,
    )
        .into_response())
}

pub(crate) async fn start_stream(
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

pub(crate) async fn stream_heartbeat(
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

pub(crate) async fn subscribe_credentials(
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

pub(crate) async fn stop_stream(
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
