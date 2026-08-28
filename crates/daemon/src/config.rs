use std::collections::HashMap;
use std::path::{Path, PathBuf};

use figment::Figment;
use figment::providers::{Env, Format, Toml};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct Config {
    pub cpu: CpuConfig,
    pub memory: MemoryConfig,
    pub network: NetworkConfig,
    pub disk: DiskConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct CpuConfig {
    pub interval_ms: u64,
    pub history_retention_secs: u64,
    pub change_threshold_percent: f64,
}

impl Default for CpuConfig {
    fn default() -> Self {
        Self {
            interval_ms: 100,
            history_retention_secs: 60,
            change_threshold_percent: 1.0,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct MemoryConfig {
    pub interval_ms: u64,
    pub history_retention_secs: u64,
    pub change_threshold_bytes: u64,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            interval_ms: 100,
            history_retention_secs: 60,
            change_threshold_bytes: 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum NetworkMode {
    #[default]
    Auto,
    Allowlist,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct NetworkConfig {
    pub mode: NetworkMode,
    pub interfaces: Vec<String>,
    pub interval_ms: u64,
    pub history_retention_secs: u64,
    pub change_threshold_bps: u64,
    /// Drop links whose operstate is "down" — an adapter that is off, not merely disconnected.
    pub hide_inactive: bool,
    /// Interface name to display name, overriding the daemon's classification.
    pub labels: HashMap<String, String>,
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            mode: NetworkMode::default(),
            interfaces: Vec::new(),
            interval_ms: 200,
            history_retention_secs: 60,
            change_threshold_bps: 1024,
            hide_inactive: true,
            labels: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DiskMode {
    #[default]
    Auto,
    Explicit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DiskDisplay {
    #[default]
    FreeGib,
    UsedGib,
    Percent,
}

impl DiskDisplay {
    pub fn as_str(self) -> &'static str {
        match self {
            DiskDisplay::FreeGib => "free_gib",
            DiskDisplay::UsedGib => "used_gib",
            DiskDisplay::Percent => "percent",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct DiskConfig {
    pub mode: DiskMode,
    pub mounts: Vec<String>,
    pub capacity_interval_secs: u64,
    pub capacity_retention_secs: u64,
    pub capacity_change_threshold_bytes: u64,
    pub throughput_interval_ms: u64,
    pub throughput_retention_secs: u64,
    pub throughput_change_threshold_bps: u64,
    pub display: DiskDisplay,
    /// Mount point to display name, overriding the volume label the daemon resolves.
    pub labels: HashMap<String, String>,
}

impl Default for DiskConfig {
    fn default() -> Self {
        Self {
            mode: DiskMode::default(),
            mounts: Vec::new(),
            capacity_interval_secs: 5,
            capacity_retention_secs: 1800,
            capacity_change_threshold_bytes: 1024 * 1024,
            throughput_interval_ms: 200,
            throughput_retention_secs: 60,
            throughput_change_threshold_bps: 65536,
            display: DiskDisplay::default(),
            labels: HashMap::new(),
        }
    }
}

pub fn default_config_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("real-vitals")
        .join("config.toml")
}

pub fn load(path: &Path) -> Result<Config, Box<figment::Error>> {
    Figment::new()
        .merge(Toml::file(path))
        .merge(Env::prefixed("REAL_VITALS_").split("__"))
        .extract()
        .map_err(Box::new)
}

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    /// The example is the documented reference for every tunable, so a key that
    /// no longer deserializes should fail here rather than in a user's config.
    #[test]
    fn example_config_matches_the_current_schema() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../config/real-vitals.example.toml");
        let cfg = load(&path).expect("example config should parse against the current schema");

        check!(cfg.network.hide_inactive);
        check!(cfg.disk.display == DiskDisplay::FreeGib);
        check!(cfg.cpu.interval_ms == 100);
    }
}
