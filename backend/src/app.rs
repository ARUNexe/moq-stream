use crate::cloudflare::CloudflareClient;
use crate::config::Settings;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use serde::Serialize;
use sqlx::postgres::PgPoolOptions;
use std::{io, path::PathBuf, sync::Arc};
use tower_http::services::ServeDir;

use crate::{
    cleanup::cleanup_worker,
    guest::{guest_session, update_username},
    state::AppState,
    streams::{
        create_stream, get_thumbnail, list_streams, put_thumbnail, start_stream, stop_stream,
        stream_heartbeat, subscribe_credentials, viewer_heartbeat, viewer_leave,
    },
};

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

pub(crate) struct ApiError {
    pub(crate) status: StatusCode,
    message: &'static str,
}

impl ApiError {
    pub(crate) fn new(status: StatusCode, message: &'static str) -> Self {
        Self { status, message }
    }

    pub(crate) fn database(context: &'static str, error: sqlx::Error) -> Self {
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

pub(crate) async fn run() -> io::Result<()> {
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
        .route(
            "/api/streams/{id}/viewers",
            post(viewer_heartbeat).delete(viewer_leave),
        )
        .route(
            "/api/streams/{id}/thumbnail",
            get(get_thumbnail)
                .put(put_thumbnail)
                .layer(DefaultBodyLimit::max(512 * 1024)),
        )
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
