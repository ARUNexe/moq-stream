CREATE TABLE guests (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX guests_username_lower_idx ON guests (lower(username));

CREATE TABLE guest_sessions (
    token_hash BYTEA PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    guest_id UUID NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX guest_sessions_guest_id_idx ON guest_sessions (guest_id);
CREATE INDEX guest_sessions_expiry_idx ON guest_sessions (expires_at);

CREATE TABLE streams (
    id UUID PRIMARY KEY,
    owner_guest_id UUID NOT NULL REFERENCES guests(id),
    create_key UUID NOT NULL,
    title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
    path TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'live', 'ending', 'ended', 'failed')),
    thumbnail BYTEA,
    thumbnail_updated_at TIMESTAMPTZ,
    publisher_lease_expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    ended_reason TEXT,
    UNIQUE (owner_guest_id, create_key)
);

CREATE INDEX streams_live_created_idx ON streams (created_at DESC) WHERE status = 'live';
CREATE INDEX streams_expired_lease_idx ON streams (publisher_lease_expires_at) WHERE status = 'live';
CREATE INDEX streams_owner_created_idx ON streams (owner_guest_id, created_at DESC);

CREATE TABLE viewer_sessions (
    stream_id UUID NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    session_id UUID NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (stream_id, session_id)
);

CREATE INDEX viewer_sessions_active_idx ON viewer_sessions (stream_id, last_seen_at DESC);

CREATE TABLE relays (
    id UUID PRIMARY KEY,
    stream_id UUID NOT NULL UNIQUE REFERENCES streams(id),
    provider TEXT NOT NULL DEFAULT 'cloudflare' CHECK (provider = 'cloudflare'),
    cloudflare_relay_id TEXT UNIQUE,
    relay_url TEXT NOT NULL,
    publish_token_jti TEXT,
    subscribe_token_jti TEXT,
    publish_token_ciphertext BYTEA,
    subscribe_token_ciphertext BYTEA,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'deleting', 'cleanup_pending', 'deleted', 'failed')),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX relays_cleanup_idx ON relays (status, created_at)
    WHERE status IN ('deleting', 'cleanup_pending');
