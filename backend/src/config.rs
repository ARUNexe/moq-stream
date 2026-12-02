use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{env, fs, path::PathBuf, time::Duration};

#[derive(Clone)]
pub struct Settings {
    pub database_url: String,
    pub relay_url: String,
    pub cloudflare_api_base: String,
    pub cloudflare_account_id: String,
    pub cloudflare_api_token: String,
    pub token_encryption_key: [u8; 32],
    pub cookie_secure: bool,
    pub session_ttl: Duration,
    pub heartbeat_interval: Duration,
    pub publisher_lease: Duration,
    pub cleanup_interval: Duration,
    pub max_live_streams: i64,
    pub stream_start_timeout_seconds: i64,
}

impl Settings {
    pub fn from_environment() -> Result<Self, String> {
        let database_url = setting("DATABASE_URL")?;
        let relay_url = setting("CLOUDFLARE_MOQ_RELAY_URL")?
            .trim_end_matches('/')
            .to_owned();
        let cloudflare_api_base = setting_or(
            "CLOUDFLARE_API_BASE_URL",
            "https://api.cloudflare.com/client/v4",
        )?
        .trim_end_matches('/')
        .to_owned();
        let cloudflare_account_id = setting("CLOUDFLARE_ACCOUNT_ID")?;
        let cloudflare_api_token = setting("CLOUDFLARE_API_TOKEN")?;
        let key = STANDARD
            .decode(setting("TOKEN_ENCRYPTION_KEY")?)
            .map_err(|_| "TOKEN_ENCRYPTION_KEY must be base64 for 32 random bytes".to_owned())?;
        let token_encryption_key: [u8; 32] = key
            .try_into()
            .map_err(|_| "TOKEN_ENCRYPTION_KEY must be base64 for 32 random bytes".to_owned())?;

        let app_env = setting_or("APP_ENV", "development")?;
        let cookie_secure = match setting_optional("GUEST_COOKIE_SECURE")? {
            Some(value) => value
                .parse()
                .map_err(|_| "GUEST_COOKIE_SECURE must be true or false".to_owned())?,
            None => app_env.eq_ignore_ascii_case("production"),
        };

        let session_ttl = seconds("GUEST_SESSION_TTL_SECONDS", 2_592_000)?;
        let heartbeat_interval = seconds("STREAM_HEARTBEAT_INTERVAL_SECONDS", 20)?;
        let publisher_lease = seconds("PUBLISHER_LEASE_SECONDS", 90)?;
        let cleanup_interval = seconds("CLEANUP_INTERVAL_SECONDS", 15)?;
        let max_live_streams = positive_i64("MAX_LIVE_STREAMS", 50)?;
        let stream_start_timeout_seconds = positive_i64("STREAM_START_TIMEOUT_SECONDS", 300)?;
        if publisher_lease <= heartbeat_interval {
            return Err(
                "PUBLISHER_LEASE_SECONDS must be greater than STREAM_HEARTBEAT_INTERVAL_SECONDS"
                    .to_owned(),
            );
        }

        Ok(Self {
            database_url,
            relay_url,
            cloudflare_api_base,
            cloudflare_account_id,
            cloudflare_api_token,
            token_encryption_key,
            cookie_secure,
            session_ttl,
            heartbeat_interval,
            publisher_lease,
            cleanup_interval,
            max_live_streams,
            stream_start_timeout_seconds,
        })
    }
}

fn positive_i64(name: &str, default: i64) -> Result<i64, String> {
    let value = setting_or(name, &default.to_string())?
        .parse::<i64>()
        .map_err(|_| format!("{name} must be a positive integer"))?;
    if value == 0 {
        return Err(format!("{name} must be greater than zero"));
    }
    Ok(value)
}

fn seconds(name: &str, default: u64) -> Result<Duration, String> {
    let value = setting_or(name, &default.to_string())?
        .parse::<u64>()
        .map_err(|_| format!("{name} must be a positive number of seconds"))?;
    if value == 0 {
        return Err(format!("{name} must be greater than zero"));
    }
    Ok(Duration::from_secs(value))
}

fn setting(name: &str) -> Result<String, String> {
    setting_optional(name)?.ok_or_else(|| format!("Missing required setting {name}"))
}

fn setting_or(name: &str, default: &str) -> Result<String, String> {
    Ok(setting_optional(name)?.unwrap_or_else(|| default.to_owned()))
}

fn setting_optional(name: &str) -> Result<Option<String>, String> {
    if let Ok(value) = env::var(name) {
        if !value.trim().is_empty() {
            return Ok(Some(value));
        }
    }

    // Support running from either the backend directory or the repository root.
    for path in [PathBuf::from(".env"), PathBuf::from("backend/.env")] {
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
                    return Ok(Some(value.to_owned()));
                }
            }
        }
    }
    Ok(None)
}
