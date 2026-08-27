use tracing::warn;

use crate::dbus::Vitals;
use crate::error::{CollectorError, Result};

use super::{CollectorContext, buffer_capacity, crossed_threshold, make_interval};

const PROC_STAT: &str = "/proc/stat";

/// user, nice, system, idle, iowait, irq, softirq, steal
struct CpuTicks {
    idle: u64,
    total: u64,
}

fn read_cpu_ticks() -> Result<CpuTicks> {
    let content = std::fs::read_to_string(PROC_STAT).map_err(|source| CollectorError::Read {
        path: PROC_STAT,
        source,
    })?;
    let line = content
        .lines()
        .next()
        .ok_or_else(|| CollectorError::Parse {
            path: PROC_STAT,
            reason: "empty file".to_string(),
        })?;
    let fields: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|f| f.parse().ok())
        .collect();
    if fields.len() < 5 {
        return Err(CollectorError::Parse {
            path: PROC_STAT,
            reason: format!("expected >=5 cpu fields, got {}", fields.len()),
        });
    }
    let idle = fields[3] + fields.get(4).copied().unwrap_or(0);
    let total: u64 = fields.iter().sum();
    Ok(CpuTicks { idle, total })
}

fn percent_between(prev: &CpuTicks, cur: &CpuTicks) -> Option<f64> {
    let total_delta = cur.total.saturating_sub(prev.total);
    if total_delta == 0 {
        return None;
    }
    let idle_delta = cur.idle.saturating_sub(prev.idle);
    Some(100.0 * (1.0 - idle_delta as f64 / total_delta as f64))
}

pub async fn run(mut ctx: CollectorContext) {
    let mut cfg = ctx.config_rx.borrow().cpu.clone();
    let mut interval = make_interval(cfg.interval_ms);
    let mut last_ticks: Option<CpuTicks> = read_cpu_ticks().ok();
    let mut last_emitted: Option<f64> = None;

    loop {
        tokio::select! {
            _ = interval.tick() => {
                match read_cpu_ticks() {
                    Ok(ticks) => {
                        if let Some(prev) = &last_ticks
                            && let Some(percent) = percent_between(prev, &ticks) {
                                let cap = buffer_capacity(cfg.history_retention_secs, cfg.interval_ms);
                                ctx.history.lock().await.push("cpu", "total", percent, cap);

                                if crossed_threshold(last_emitted, percent, cfg.change_threshold_percent) {
                                    if let Ok(iface_ref) = ctx.connection.object_server()
                                        .interface::<_, Vitals>(crate::dbus::OBJECT_PATH).await
                                    {
                                        let mut iface = iface_ref.get_mut().await;
                                        iface.cpu_percent = percent;
                                        let _ = iface.cpu_percent_changed(iface_ref.signal_emitter()).await;
                                    }
                                    last_emitted = Some(percent);
                                }
                            }
                        last_ticks = Some(ticks);
                    }
                    Err(e) => warn!("cpu sample failed: {e}"),
                }
            }
            Ok(()) = ctx.config_rx.changed() => {
                cfg = ctx.config_rx.borrow().cpu.clone();
                interval = make_interval(cfg.interval_ms);
            }
            () = ctx.token.cancelled() => break,
        }
    }
}
