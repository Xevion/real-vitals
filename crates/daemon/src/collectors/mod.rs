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
