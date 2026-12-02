use sqlx::Row;
use std::sync::Arc;
use tokio::time::MissedTickBehavior;
use uuid::Uuid;

use crate::state::AppState;

pub(crate) async fn mark_stream_failed(state: &AppState, stream_id: Uuid, reason: &str) {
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

pub(crate) async fn record_cleanup_pending(
    state: &AppState,
    stream_id: Uuid,
    cloudflare_relay_id: &str,
) {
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

pub(crate) async fn cleanup_stream(state: &AppState, stream_id: Uuid) -> Result<bool, String> {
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

pub(crate) async fn cleanup_worker(state: Arc<AppState>) {
    let mut interval = tokio::time::interval(state.settings.cleanup_interval);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        if let Err(error) = expire_publishers(&state).await {
            eprintln!("Publisher lease cleanup failed: {error}");
        }
        if let Err(error) = expire_unstarted_streams(&state).await {
            eprintln!("Unstarted stream cleanup failed: {error}");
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

async fn expire_unstarted_streams(state: &AppState) -> Result<(), sqlx::Error> {
    let ids = sqlx::query_scalar::<_, Uuid>(
        "WITH expired AS ( \
           SELECT id FROM streams WHERE status = 'ready' \
             AND updated_at <= NOW() - ($1::double precision * INTERVAL '1 second') \
           ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 50 \
         ) \
         UPDATE streams s SET status = 'ending', ended_at = COALESCE(s.ended_at, NOW()), \
           ended_reason = 'publisher_not_started', updated_at = NOW() \
         FROM expired WHERE s.id = expired.id RETURNING s.id",
    )
    .bind(state.settings.stream_start_timeout_seconds)
    .fetch_all(&state.db)
    .await?;
    for id in ids {
        if let Err(error) = cleanup_stream(state, id).await {
            eprintln!("Could not clean up unstarted stream {id}: {error}");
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
