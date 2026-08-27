use tracing::warn;

use crate::dbus::Vitals;
use crate::error::{CollectorError, Result};

use super::{CollectorContext, buffer_capacity, crossed_threshold, make_interval};

const PROC_MEMINFO: &str = "/proc/meminfo";

fn read_mem_bytes() -> Result<(u64, u64)> {
    let content = std::fs::read_to_string(PROC_MEMINFO).map_err(|source| CollectorError::Read {
        path: PROC_MEMINFO,
        source,
    })?;

    let mut total_kb = None;
    let mut available_kb = None;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = parse_kb(rest);
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            available_kb = parse_kb(rest);
        }
        if total_kb.is_some() && available_kb.is_some() {
            break;
        }
    }

    let total_kb = total_kb.ok_or_else(|| CollectorError::Parse {
        path: PROC_MEMINFO,
        reason: "missing MemTotal".to_string(),
    })?;
    let available_kb = available_kb.ok_or_else(|| CollectorError::Parse {
        path: PROC_MEMINFO,
        reason: "missing MemAvailable".to_string(),
    })?;

    let total = total_kb * 1024;
    let used = total.saturating_sub(available_kb * 1024);
    Ok((used, total))
}

fn parse_kb(field: &str) -> Option<u64> {
    field.trim().trim_end_matches("kB").trim().parse().ok()
}

pub async fn run(mut ctx: CollectorContext) {
    let mut cfg = ctx.config_rx.borrow().memory.clone();
    let mut interval = make_interval(cfg.interval_ms);
    let mut last_emitted: Option<f64> = None;

    loop {
        tokio::select! {
            _ = interval.tick() => {
                match read_mem_bytes() {
                    Ok((used, total)) => {
                        let cap = buffer_capacity(cfg.history_retention_secs, cfg.interval_ms);
                        ctx.history.lock().await.push("memory", "used", used as f64, cap);

                        if crossed_threshold(last_emitted, used as f64, cfg.change_threshold_bytes as f64) {
                            if let Ok(iface_ref) = ctx.connection.object_server()
                                .interface::<_, Vitals>(crate::dbus::OBJECT_PATH).await
                            {
                                let mut iface = iface_ref.get_mut().await;
                                iface.mem_used_bytes = used;
                                iface.mem_total_bytes = total;
                                let _ = iface.mem_used_bytes_changed(iface_ref.signal_emitter()).await;
                                let _ = iface.mem_total_bytes_changed(iface_ref.signal_emitter()).await;
                            }
                            last_emitted = Some(used as f64);
                        }
                    }
                    Err(e) => warn!("memory sample failed: {e}"),
                }
            }
            Ok(()) = ctx.config_rx.changed() => {
                cfg = ctx.config_rx.borrow().memory.clone();
                interval = make_interval(cfg.interval_ms);
            }
            () = ctx.token.cancelled() => break,
        }
    }
}
