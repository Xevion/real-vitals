use tracing::warn;

use crate::error::{CollectorError, Result};

use super::{CollectorContext, buffer_capacity, crossed_threshold, make_interval, with_vitals};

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
    parse_cpu_ticks(&content)
}

fn parse_cpu_ticks(content: &str) -> Result<CpuTicks> {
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
                                    with_vitals(&ctx, async |iface_ref| {
                                        let mut iface = iface_ref.get_mut().await;
                                        iface.cpu_percent = percent;
                                        let _ = iface.cpu_percent_changed(iface_ref.signal_emitter()).await;
                                    }).await;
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

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    const SAMPLE: &str = "cpu  100 20 30 700 50 0 0 0 0 0\ncpu0 50 10 15 350 25 0 0 0 0 0\n";

    #[test]
    fn counts_iowait_as_idle_and_everything_as_total() {
        let ticks = parse_cpu_ticks(SAMPLE).expect("a leading cpu line parses");
        check!(ticks.idle == 750);
        check!(ticks.total == 900);
    }

    #[test]
    fn rejects_a_file_it_cannot_read_a_cpu_line_from() {
        check!(parse_cpu_ticks("").is_err());
        check!(parse_cpu_ticks("cpu 1 2 3\n").is_err());
    }

    #[test]
    fn busy_is_the_share_of_the_interval_that_was_not_idle() {
        let prev = CpuTicks {
            idle: 100,
            total: 200,
        };
        let current = CpuTicks {
            idle: 150,
            total: 300,
        };
        check!(percent_between(&prev, &current) == Some(50.0));
    }

    #[test]
    fn a_fully_idle_and_a_fully_busy_interval_read_as_their_extremes() {
        let base = CpuTicks {
            idle: 100,
            total: 200,
        };
        let idle = CpuTicks {
            idle: 200,
            total: 300,
        };
        let busy = CpuTicks {
            idle: 100,
            total: 300,
        };
        check!(percent_between(&base, &idle) == Some(0.0));
        check!(percent_between(&base, &busy) == Some(100.0));
    }

    /// Two reads inside one tick of the kernel's clock; there is no sample yet.
    #[test]
    fn an_interval_with_no_ticks_in_it_has_no_reading() {
        let ticks = CpuTicks {
            idle: 100,
            total: 200,
        };
        let same = CpuTicks {
            idle: 100,
            total: 200,
        };
        check!(percent_between(&ticks, &same).is_none());
    }
}
