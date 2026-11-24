use axum::{
    Json, Router,
    extract::State,
    http::{HeaderValue, header},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Serialize;
use std::{env, fs, io, path::PathBuf, sync::Arc};
use tower_http::services::ServeDir;

#[derive(Clone)]
struct AppState {
    relay_url: String,
    publish_token: String,
    subscribe_token: String,
}

#[derive(Serialize)]
struct RelayCredentials {
    relay_url: String,
    token: String,
}

impl AppState {
    fn from_environment() -> Result<Self, String> {
        let relay_url = setting("CLOUDFLARE_MOQ_RELAY_URL")?;
        let publish_token = setting("CLOUDFLARE_MOQ_PUBLISH_TOKEN")?;
        let subscribe_token = setting("CLOUDFLARE_MOQ_SUBSCRIBE_TOKEN")?;

        Ok(Self {
            relay_url: relay_url.trim_end_matches('/').to_owned(),
            publish_token,
            subscribe_token,
        })
    }
}

fn setting(name: &str) -> Result<String, String> {
    if let Ok(value) = env::var(name) {
        if !value.trim().is_empty() {
            return Ok(value);
        }
    }

    // Support running from either the backend directory or the repository root.
    for path in [".env", "backend/.env"] {
        let Ok(contents) = fs::read_to_string(path) else {
            continue;
        };

        for line in contents.lines().map(str::trim) {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            if key.trim() == name {
                let value = value.trim().trim_matches('"').trim_matches('\'');
                if !value.is_empty() {
                    return Ok(value.to_owned());
                }
            }
        }
    }

    Err(format!("Missing required setting {name}; set it in the environment or backend/.env"))
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let state = Arc::new(AppState::from_environment().unwrap_or_else(|error| {
        eprintln!("Configuration error: {error}");
        std::process::exit(1);
    }));

    let web_dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../webapp/dist");
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/relay/publish", get(publish_credentials))
        .route("/api/relay/subscribe", get(subscribe_credentials))
        .with_state(state)
        .fallback_service(ServeDir::new(web_dist))
        .layer(middleware::map_response(cross_origin_isolation_headers));

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
    println!("Starting server on port 3000");
    axum::serve(listener, app).await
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

async fn health() -> &'static str {
    "ok"
}

async fn publish_credentials(State(state): State<Arc<AppState>>) -> Response {
    credential_response(&state, true)
}

async fn subscribe_credentials(State(state): State<Arc<AppState>>) -> Response {
    credential_response(&state, false)
}

fn credential_response(state: &AppState, publish: bool) -> Response {
    let token = if publish {
        state.publish_token.clone()
    } else {
        state.subscribe_token.clone()
    };

    let mut response = Json(RelayCredentials {
        relay_url: state.relay_url.clone(),
        token,
    })
    .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    response
}
