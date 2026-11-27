use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{Duration as ChronoDuration, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use uuid::Uuid;

use crate::{app::ApiError, security, state::AppState};

#[derive(Serialize)]
struct GuestSessionResponse {
    guest_id: Uuid,
    username: String,
    created: bool,
}

#[derive(Deserialize)]
pub(crate) struct UpdateUsernameRequest {
    username: String,
}

#[derive(Serialize)]
pub(crate) struct UsernameResponse {
    username: String,
}
pub(crate) async fn guest_session(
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

pub(crate) async fn update_username(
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

pub(crate) async fn require_guest(state: &AppState, headers: &HeaderMap) -> Result<Uuid, ApiError> {
    let token = security::session_token_from_headers(headers)
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "A guest session is required"))?;
    find_guest(state, &token)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "The guest session has expired"))
}
