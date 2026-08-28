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
    use rstest::rstest;

    use super::*;

    #[rstest]
    #[case::cpu_every_100ms_for_a_minute(60, 100, 600)]
    #[case::disk_capacity_every_5s_for_half_an_hour(1800, 5000, 360)]
    #[case::no_retention_still_holds_one_sample(0, 100, 1)]
    #[case::an_interval_of_zero_reads_as_one_millisecond(60, 0, 60_000)]
    fn capacity_covers_the_retention_window(
        #[case] retention_secs: u64,
        #[case] interval_ms: u64,
        #[case] expected: usize,
    ) {
        check!(buffer_capacity(retention_secs, interval_ms) == expected);
    }

    #[rstest]
    #[case::nothing_published_yet(None, 0.0, 1000.0, true)]
    #[case::a_rise_that_reaches_the_threshold(Some(10.0), 11.0, 1.0, true)]
    #[case::a_fall_that_reaches_the_threshold(Some(10.0), 9.0, 1.0, true)]
    #[case::movement_under_the_threshold(Some(10.0), 10.5, 1.0, false)]
    #[case::no_movement_at_all(Some(10.0), 10.0, 1.0, false)]
    fn a_reading_is_published_once_it_has_moved_far_enough(
        #[case] last: Option<f64>,
        #[case] new: f64,
        #[case] threshold: f64,
        #[case] expected: bool,
    ) {
        check!(crossed_threshold(last, new, threshold) == expected);
    }

    #[rstest]
    #[case::two_kilobytes_in_a_second(1_000, 3_000, 1.0, 2_000)]
    #[case::half_a_second_reads_as_twice_the_rate(1_000, 3_000, 0.5, 4_000)]
    #[case::an_idle_link(1_000, 1_000, 2.0, 0)]
    #[case::a_counter_that_reset_under_us(5_000, 12, 1.0, 0)]
    #[case::a_frame_with_no_time_in_it(0, 5_000, 0.0, 0)]
    #[case::a_frame_that_went_backwards(0, 5_000, -1.0, 0)]
    fn a_rate_is_the_delta_over_the_time_it_took(
        #[case] prev: u64,
        #[case] current: u64,
        #[case] elapsed_secs: f64,
        #[case] expected: u64,
    ) {
        check!(bytes_per_sec(prev, current, elapsed_secs) == expected);
    }
}
