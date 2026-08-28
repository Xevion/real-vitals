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
    use rstest::{fixture, rstest};
    use tempfile::TempDir;

    use super::*;

    /// A config directory that outlives the test body but not the test.
    #[fixture]
    fn dir() -> TempDir {
        tempfile::tempdir().expect("a temp dir")
    }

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

    fn write_config(dir: &TempDir, body: &str) -> PathBuf {
        let path = dir.path().join("config.toml");
        std::fs::write(&path, body).expect("the config is written");
        path
    }

    /// Config is hand-edited and hot-reloaded, so a file naming one tunable has
    /// to leave every other one at its default rather than zeroing it.
    #[rstest]
    fn a_partial_file_leaves_the_rest_at_their_defaults(dir: TempDir) {
        let path = write_config(&dir, "[cpu]\ninterval_ms = 500\n");
        let cfg = load(&path).expect("a partial config parses");

        check!(cfg.cpu.interval_ms == 500);
        check!(cfg.cpu.history_retention_secs == CpuConfig::default().history_retention_secs);
        check!(cfg.memory.interval_ms == MemoryConfig::default().interval_ms);
        check!(cfg.disk.capacity_interval_secs == DiskConfig::default().capacity_interval_secs);
    }

    #[rstest]
    fn a_missing_file_is_the_default_configuration(dir: TempDir) {
        let cfg = load(&dir.path().join("absent.toml")).expect("an absent config is not an error");

        check!(cfg.cpu.interval_ms == CpuConfig::default().interval_ms);
        check!(cfg.network.mode == NetworkMode::Auto);
    }

    #[rstest]
    fn modes_and_labels_come_through_as_written(dir: TempDir) {
        let path = write_config(
            &dir,
            "[network]\nmode = \"allowlist\"\ninterfaces = [\"eno1\"]\n\n[network.labels]\neno1 = \"Desk\"\n\n[disk]\nmode = \"explicit\"\nmounts = [\"/\"]\ndisplay = \"percent\"\n",
        );
        let cfg = load(&path).expect("a full config parses");

        check!(cfg.network.mode == NetworkMode::Allowlist);
        check!(cfg.network.interfaces == vec!["eno1".to_string()]);
        check!(cfg.network.labels["eno1"] == "Desk");
        check!(cfg.disk.mode == DiskMode::Explicit);
        check!(cfg.disk.display == DiskDisplay::Percent);
    }

    #[rstest]
    #[case::a_string_where_a_number_belongs("[cpu]\ninterval_ms = \"every so often\"\n")]
    #[case::an_unknown_display_mode("[disk]\ndisplay = \"terabytes\"\n")]
    #[case::an_unknown_network_mode("[network]\nmode = \"everything\"\n")]
    #[case::not_toml_at_all("{ cpu: 100 }\n")]
    fn a_malformed_file_is_an_error_rather_than_a_silent_default(dir: TempDir, #[case] body: &str) {
        let path = write_config(&dir, body);
        check!(load(&path).is_err());
    }
}
