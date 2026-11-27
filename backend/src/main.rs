mod app;
mod cleanup;
mod cloudflare;
mod config;
mod guest;
mod security;
mod state;
mod streams;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    app::run().await
}
