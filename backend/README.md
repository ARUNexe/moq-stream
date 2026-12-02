# Rust backend

## Local setup

1. Start a local PostgreSQL server and create a database named `moq_stream`.
2. Copy `.env.example` to `.env` and set the database URL, Cloudflare account ID, Cloudflare API token, relay URL, and token encryption key.
3. Run `cargo run` from this directory. The server applies the SQL migrations at startup and listens on port `3000`.

The encryption key must be base64 for 32 random bytes. Keep it outside source control. The Cloudflare API token must have permission to create and delete MoQ relays.

## Stream API

- `POST /api/guest/session` creates or resumes the browser guest session.
- `PATCH /api/guest/username` changes the signed-in guest's unique username.
- `GET /api/streams` lists live streams.
- `POST /api/streams` creates a stream. The JSON body has `title` and a unique UUID `request_id` for safe retries.
- `POST /api/streams/{id}/start` starts the publisher lease.
- `POST /api/streams/{id}/heartbeat` renews the lease.
- `GET /api/streams/{id}/subscribe` returns the stream's subscribe-only token.
- `DELETE /api/streams/{id}` ends the stream and queues relay cleanup if Cloudflare is unavailable.

The default heartbeat interval is 20 seconds. The default publisher lease is 90 seconds. The backend checks the lease every 15 seconds and removes expired streams from the live list before it retries relay deletion.

`MAX_LIVE_STREAMS` sets the maximum number of active relay records. It defaults to 50. The limit includes relays that are provisioning, ready, live, or waiting for cleanup. The backend rejects new stream requests with HTTP 429 when it reaches the limit. `STREAM_START_TIMEOUT_SECONDS` defaults to 300; the backend deletes a ready relay if its publisher does not start within that time.

The browser must send same-origin requests with credentials enabled so it includes the guest cookie. The current web client still uses the previous shared-relay endpoints and needs a separate update to use this API.
