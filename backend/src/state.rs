use crate::{cloudflare::CloudflareClient, config::Settings};
use sqlx::PgPool;

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) db: PgPool,
    pub(crate) cloudflare: CloudflareClient,
    pub(crate) settings: Settings,
}
