pub mod cpu;
pub mod disk;
pub mod memory;
pub mod network;

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, watch};
use tokio::time::{Interval, MissedTickBehavior};
use tokio_util::sync::CancellationToken;
use zbus::Connection;
use zbus::object_server::InterfaceRef;

use crate::config::Config;
use crate::dbus::Vitals;
use crate::history::HistoryStore;

#[derive(Clone)]
pub struct CollectorContext {
    pub connection: Connection,
    pub history: Arc<Mutex<HistoryStore>>,
    pub config_rx: watch::Receiver<Config>,
    pub token: CancellationToken,
}

pub fn make_interval(millis: u64) -> Interval {
    let mut interval = tokio::time::interval(Duration::from_millis(millis.max(1)));
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    interval
}

/// Ring buffer capacity in samples for a given retention window and sample interval.
pub fn buffer_capacity(retention_secs: u64, interval_millis: u64) -> usize {
    ((retention_secs * 1000) / interval_millis.max(1)).max(1) as usize
}

pub fn crossed_threshold(last: Option<f64>, new: f64, threshold: f64) -> bool {
    match last {
        None => true,
        Some(prev) => (new - prev).abs() >= threshold,
    }
}

/// Rate between two readings of a monotonic byte counter.
///
/// The counter resets when its device goes away and comes back, which would
/// otherwise read as one enormous negative delta; saturating makes it a zero.
pub fn bytes_per_sec(prev: u64, current: u64, elapsed_secs: f64) -> u64 {
    if elapsed_secs <= 0.0 {
        return 0;
    }
    (current.saturating_sub(prev) as f64 / elapsed_secs) as u64
}

/// Runs `f` against the exported Vitals interface; a no-op once it is gone.
pub async fn with_vitals(ctx: &CollectorContext, f: impl AsyncFnOnce(InterfaceRef<Vitals>)) {
    if let Ok(iface_ref) = ctx
        .connection
        .object_server()
        .interface::<_, Vitals>(crate::dbus::OBJECT_PATH)
        .await
    {
        f(iface_ref).await;
    }
}

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    #[test]
    fn capacity_covers_the_retention_window() {
        check!(buffer_capacity(60, 100) == 600);
        check!(buffer_capacity(1800, 5000) == 360);
    }

    #[test]
    fn capacity_holds_at_least_one_sample() {
        check!(buffer_capacity(0, 100) == 1);
        check!(buffer_capacity(60, 0) == 60_000);
    }

    #[test]
    fn a_first_reading_always_crosses() {
        check!(crossed_threshold(None, 0.0, 1000.0));
    }

    #[test]
    fn a_reading_crosses_in_either_direction_at_the_threshold() {
        check!(crossed_threshold(Some(10.0), 11.0, 1.0));
        check!(crossed_threshold(Some(10.0), 9.0, 1.0));
        check!(!crossed_threshold(Some(10.0), 10.5, 1.0));
    }

    #[test]
    fn rate_divides_the_delta_by_the_time_it_took() {
        check!(bytes_per_sec(1_000, 3_000, 1.0) == 2_000);
        check!(bytes_per_sec(1_000, 3_000, 0.5) == 4_000);
        check!(bytes_per_sec(1_000, 1_000, 2.0) == 0);
    }

    #[test]
    fn a_counter_that_went_backwards_reads_as_idle() {
        check!(bytes_per_sec(5_000, 12, 1.0) == 0);
    }

    #[test]
    fn a_frame_with_no_time_in_it_reads_as_idle() {
        check!(bytes_per_sec(0, 5_000, 0.0) == 0);
        check!(bytes_per_sec(0, 5_000, -1.0) == 0);
    }
}
