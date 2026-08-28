use tracing::warn;

use crate::error::{CollectorError, Result};

use super::{CollectorContext, buffer_capacity, crossed_threshold, make_interval, with_vitals};

const PROC_MEMINFO: &str = "/proc/meminfo";

fn read_mem_bytes() -> Result<(u64, u64)> {
    let content = std::fs::read_to_string(PROC_MEMINFO).map_err(|source| CollectorError::Read {
        path: PROC_MEMINFO,
        source,
    })?;
    parse_mem_bytes(&content)
}

/// Returns (used, total) in bytes. Used is derived from MemAvailable rather
/// than MemFree, so cache the kernel can hand back does not read as used.
fn parse_mem_bytes(content: &str) -> Result<(u64, u64)> {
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
                            with_vitals(&ctx, async |iface_ref| {
                                let mut iface = iface_ref.get_mut().await;
                                iface.mem_used_bytes = used;
                                iface.mem_total_bytes = total;
                                let _ = iface.mem_used_bytes_changed(iface_ref.signal_emitter()).await;
                                let _ = iface.mem_total_bytes_changed(iface_ref.signal_emitter()).await;
                            }).await;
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

#[cfg(test)]
mod tests {
    use assert2::check;
    use rstest::rstest;

    use super::*;

    const SAMPLE: &str = "MemTotal:       32768 kB\nMemFree:         2048 kB\nBuffers:          512 kB\nMemAvailable:    8192 kB\nCached:          4096 kB\n";

    #[test]
    fn reports_used_and_total_in_bytes() {
        let (used, total) = parse_mem_bytes(SAMPLE).expect("meminfo parses");
        check!(total == 32768 * 1024);
        check!(used == (32768 - 8192) * 1024);
    }

    #[test]
    fn measures_used_against_available_rather_than_free() {
        let (used, _) = parse_mem_bytes(SAMPLE).expect("meminfo parses");
        // MemFree is 2048 kB; counting reclaimable cache as used would say so.
        check!(used != (32768 - 2048) * 1024);
    }

    #[rstest]
    #[case::missing_available("MemTotal: 32768 kB\n")]
    #[case::missing_total("MemAvailable: 8192 kB\n")]
    #[case::empty_file("")]
    #[case::a_size_that_is_not_a_number("MemTotal: plenty kB\nMemAvailable: 8192 kB\n")]
    fn rejects_a_file_missing_either_field(#[case] content: &str) {
        check!(parse_mem_bytes(content).is_err());
    }

    /// The two fields are sampled at slightly different moments, so available
    /// can read above total; that is a zero, not an underflow.
    #[test]
    fn never_reports_more_used_than_there_is() {
        let (used, total) =
            parse_mem_bytes("MemTotal: 100 kB\nMemAvailable: 200 kB\n").expect("meminfo parses");
        check!(used == 0);
        check!(total == 100 * 1024);
    }

    #[rstest]
    #[case::padded_and_suffixed("   32768 kB", Some(32768))]
    #[case::no_space_before_the_unit("32768kB", Some(32768))]
    #[case::no_unit_at_all("32768", Some(32768))]
    #[case::not_a_number("not a number", None)]
    #[case::nothing("", None)]
    fn reads_a_size_around_its_unit_and_padding(
        #[case] field: &str,
        #[case] expected: Option<u64>,
    ) {
        check!(parse_kb(field) == expected);
    }
}
