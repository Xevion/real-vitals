use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::{Mutex, watch};
use zbus::object_server::SignalEmitter;

use crate::config::{self, Config};
use crate::history::HistoryStore;

pub const SERVICE_NAME: &str = "org.xevion.RealVitals";
pub const OBJECT_PATH: &str = "/org/xevion/RealVitals";

/// rx_bytes_per_sec, tx_bytes_per_sec
pub type NetStats = (u64, u64);
/// free_bytes, total_bytes
pub type DiskCapacityStats = (u64, u64);

/// Retention window per history category, exposed so plots track the actual
/// buffer span rather than an assumed constant.
fn history_windows(cfg: &Config) -> HashMap<String, u64> {
    HashMap::from([
        ("cpu".to_string(), cfg.cpu.history_retention_secs),
        ("memory".to_string(), cfg.memory.history_retention_secs),
        ("net_rx".to_string(), cfg.network.history_retention_secs),
        ("net_tx".to_string(), cfg.network.history_retention_secs),
        (
            "disk_capacity".to_string(),
            cfg.disk.capacity_retention_secs,
        ),
        (
            "disk_throughput".to_string(),
            cfg.disk.throughput_retention_secs,
        ),
    ])
}

pub struct Vitals {
    pub cpu_percent: f64,
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub net_interfaces: HashMap<String, NetStats>,
    pub net_labels: HashMap<String, String>,
    pub disk_capacity: HashMap<String, DiskCapacityStats>,
    pub disk_throughput: HashMap<String, u64>,
    pub disk_labels: HashMap<String, String>,
    pub disk_display: String,
    pub history_windows: HashMap<String, u64>,
    pub history: Arc<Mutex<HistoryStore>>,
    pub config_path: PathBuf,
    pub config_tx: watch::Sender<Config>,
}

impl Vitals {
    pub fn new(
        initial_config: &Config,
        history: Arc<Mutex<HistoryStore>>,
        config_path: PathBuf,
        config_tx: watch::Sender<Config>,
    ) -> Self {
        Self {
            cpu_percent: 0.0,
            mem_used_bytes: 0,
            mem_total_bytes: 0,
            net_interfaces: HashMap::new(),
            net_labels: HashMap::new(),
            disk_capacity: HashMap::new(),
            disk_throughput: HashMap::new(),
            disk_labels: HashMap::new(),
            disk_display: initial_config.disk.display.as_str().to_string(),
            history_windows: history_windows(initial_config),
            history,
            config_path,
            config_tx,
        }
    }
}

#[zbus::interface(name = "org.xevion.RealVitals1")]
impl Vitals {
    #[zbus(property)]
    fn cpu_percent(&self) -> f64 {
        self.cpu_percent
    }

    #[zbus(property)]
    fn mem_used_bytes(&self) -> u64 {
        self.mem_used_bytes
    }

    #[zbus(property)]
    fn mem_total_bytes(&self) -> u64 {
        self.mem_total_bytes
    }

    /// Initial-state snapshot only; live values arrive via NetSampled.
    #[zbus(property)]
    fn net_interfaces(&self) -> HashMap<String, NetStats> {
        self.net_interfaces.clone()
    }

    /// Interface name to display name ("Ethernet", "Wi-Fi", "Tailscale", ...).
    #[zbus(property)]
    fn net_labels(&self) -> HashMap<String, String> {
        self.net_labels.clone()
    }

    /// Initial-state snapshot only; per-mount deltas arrive via DiskCapacityChanged.
    #[zbus(property)]
    fn disk_capacity(&self) -> HashMap<String, DiskCapacityStats> {
        self.disk_capacity.clone()
    }

    /// Initial-state snapshot only; live values arrive via DiskThroughputSampled.
    #[zbus(property)]
    fn disk_throughput(&self) -> HashMap<String, u64> {
        self.disk_throughput.clone()
    }

    /// Mount point to human-readable name, from the volume label or a config override.
    #[zbus(property)]
    fn disk_labels(&self) -> HashMap<String, String> {
        self.disk_labels.clone()
    }

    /// "free_gib" | "used_gib" | "percent" — how the extension should render DiskCapacity.
    #[zbus(property)]
    fn disk_display(&self) -> String {
        self.disk_display.clone()
    }

    /// History category to its retention window in seconds. Keys match the
    /// category argument of GetHistory.
    #[zbus(property)]
    fn history_windows(&self) -> HashMap<String, u64> {
        self.history_windows.clone()
    }

    /// Every visible interface's current rate, emitted once per collector tick.
    ///
    /// A fixed cadence rather than a change threshold: a consumer that smooths
    /// its readings needs a clock. Sending the whole map keeps a total from
    /// mixing one fresh interface with three stale ones.
    #[zbus(signal)]
    pub async fn net_sampled(
        emitter: &SignalEmitter<'_>,
        interfaces: HashMap<String, NetStats>,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub async fn net_interface_added(
        emitter: &SignalEmitter<'_>,
        iface: String,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub async fn net_interface_removed(
        emitter: &SignalEmitter<'_>,
        iface: String,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub async fn disk_capacity_updated(
        emitter: &SignalEmitter<'_>,
        mount: String,
        free_bytes: u64,
        total_bytes: u64,
    ) -> zbus::Result<()>;

    /// Every tracked mount's current throughput, emitted once per collector
    /// tick on the same fixed-cadence terms as NetSampled.
    #[zbus(signal)]
    pub async fn disk_throughput_sampled(
        emitter: &SignalEmitter<'_>,
        mounts: HashMap<String, u64>,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub async fn disk_mount_added(emitter: &SignalEmitter<'_>, mount: String) -> zbus::Result<()>;

    #[zbus(signal)]
    pub async fn disk_mount_removed(emitter: &SignalEmitter<'_>, mount: String)
    -> zbus::Result<()>;

    /// Returns (timestamp, value) samples for the given category/key sparkline.
    /// category is one of: cpu, memory, net_rx, net_tx, disk_capacity, disk_throughput.
    async fn get_history(&self, category: String, key: String) -> Vec<(u64, f64)> {
        self.history.lock().await.get(&category, &key)
    }

    async fn reload_config(
        &mut self,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<()> {
        let new_config = config::load(&self.config_path)
            .map_err(|e| zbus::fdo::Error::Failed(format!("failed to reload config: {e}")))?;

        self.disk_display = new_config.disk.display.as_str().to_string();
        let _ = self.disk_display_changed(&emitter).await;

        self.history_windows = history_windows(&new_config);
        let _ = self.history_windows_changed(&emitter).await;

        self.config_tx
            .send(new_config)
            .map_err(|_| zbus::fdo::Error::Failed("config watch channel closed".to_string()))
    }
}

#[cfg(test)]
mod tests {
    use assert2::check;
    use rstest::{fixture, rstest};

    use super::*;
    use crate::config::DiskDisplay;

    /// Each retention distinct, so a window that reads from the wrong collector
    /// shows up as the wrong number rather than coincidentally matching.
    #[fixture]
    fn cfg() -> Config {
        let mut cfg = Config::default();
        cfg.cpu.history_retention_secs = 30;
        cfg.memory.history_retention_secs = 45;
        cfg.network.history_retention_secs = 90;
        cfg.disk.capacity_retention_secs = 3600;
        cfg.disk.throughput_retention_secs = 120;
        cfg
    }

    /// Every category the extension can ask GetHistory for needs a window, or a
    /// plot silently falls back to a window the buffer does not actually hold.
    #[rstest]
    #[case::cpu("cpu", 30)]
    #[case::memory("memory", 45)]
    #[case::download("net_rx", 90)]
    #[case::upload("net_tx", 90)]
    #[case::disk_capacity("disk_capacity", 3600)]
    #[case::disk_throughput("disk_throughput", 120)]
    fn every_history_category_reports_its_own_retention(
        cfg: Config,
        #[case] category: &str,
        #[case] expected: u64,
    ) {
        check!(history_windows(&cfg)[category] == expected);
    }

    #[rstest]
    fn no_category_goes_unreported(cfg: Config) {
        check!(history_windows(&cfg).len() == 6);
    }

    #[rstest]
    #[case::free(DiskDisplay::FreeGib, "free_gib")]
    #[case::used(DiskDisplay::UsedGib, "used_gib")]
    #[case::percent(DiskDisplay::Percent, "percent")]
    fn the_display_mode_crosses_the_bus_as_the_name_the_extension_reads(
        #[case] display: DiskDisplay,
        #[case] expected: &str,
    ) {
        check!(display.as_str() == expected);
    }
}
