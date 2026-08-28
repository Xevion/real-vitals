use std::collections::{HashMap, HashSet};

use nix::sys::statvfs::statvfs;
use tracing::warn;

use crate::config::{DiskConfig, DiskMode};
use crate::dbus::VitalsSignals;
use crate::error::{CollectorError, Result};

use super::{
    CollectorContext, buffer_capacity, bytes_per_sec, crossed_threshold, make_interval, with_vitals,
};

const PROC_MOUNTS: &str = "/proc/mounts";
const PROC_DISKSTATS: &str = "/proc/diskstats";
const DEV_DISK_BY_LABEL: &str = "/dev/disk/by-label";
const SECTOR_SIZE: u64 = 512;
const ROOT_LABEL: &str = "System";

/// Device families whose partitions are named `<device>p<n>`, because the
/// device name already ends in a digit: nvme0n1p2, mmcblk0p1.
const P_SUFFIX_PREFIXES: &[&str] = &["nvme", "mmcblk"];

const VIRTUAL_FS_TYPES: &[&str] = &[
    "tmpfs",
    "proc",
    "sysfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "overlay",
    "squashfs",
    "autofs",
    "mqueue",
    "tracefs",
    "debugfs",
    "configfs",
    "fusectl",
    "binfmt_misc",
    "pstore",
    "securityfs",
    "bpf",
    "ramfs",
    "rpc_pipefs",
    "nsfs",
    "selinuxfs",
    "efivarfs",
    "hugetlbfs",
];

struct MountEntry {
    mount_point: String,
    device: String,
}

fn read_mounts() -> Result<Vec<(String, String, String)>> {
    let content = std::fs::read_to_string(PROC_MOUNTS).map_err(|source| CollectorError::Read {
        path: PROC_MOUNTS,
        source,
    })?;
    Ok(parse_mounts(&content))
}

/// (device, mount point, filesystem type) per line, skipping anything shorter.
fn parse_mounts(content: &str) -> Vec<(String, String, String)> {
    content
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let device = parts.next()?.to_string();
            let mount_point = parts.next()?.to_string();
            let fs_type = parts.next()?.to_string();
            Some((device, mount_point, fs_type))
        })
        .collect()
}

fn discover_mounts(cfg: &DiskConfig) -> Result<Vec<MountEntry>> {
    Ok(select_mounts(read_mounts()?, cfg))
}

fn select_mounts(all: Vec<(String, String, String)>, cfg: &DiskConfig) -> Vec<MountEntry> {
    match cfg.mode {
        DiskMode::Explicit => all
            .into_iter()
            .filter(|(_, mount_point, _)| cfg.mounts.contains(mount_point))
            .map(|(device, mount_point, _)| MountEntry {
                mount_point,
                device,
            })
            .collect(),
        DiskMode::Auto => all
            .into_iter()
            .filter(|(device, _, fs_type)| {
                device.starts_with("/dev/") && !VIRTUAL_FS_TYPES.contains(&fs_type.as_str())
            })
            .map(|(device, mount_point, _)| MountEntry {
                mount_point,
                device,
            })
            .collect(),
    }
}

/// udev escapes bytes outside [A-Za-z0-9_-] in by-label link names as `\x<hex>`.
fn unescape_udev(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = String::with_capacity(name.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\'
            && i + 3 < bytes.len()
            && bytes[i + 1] == b'x'
            && let Ok(code) = u8::from_str_radix(&name[i + 2..i + 4], 16)
        {
            out.push(code as char);
            i += 4;
            continue;
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

/// Canonical block-device path to volume label, from the by-label symlink farm.
fn read_label_map() -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(entries) = std::fs::read_dir(DEV_DISK_BY_LABEL) else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(target) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        let Some(name) = entry.file_name().to_str().map(unescape_udev) else {
            continue;
        };
        out.insert(target.to_string_lossy().into_owned(), name);
    }
    out
}

/// Human-readable name for a mount: config override, then volume label, then
/// the trailing path segment. Root has no useful label of either kind.
fn resolve_label(cfg: &DiskConfig, entry: &MountEntry, labels: &HashMap<String, String>) -> String {
    if let Some(name) = cfg.labels.get(&entry.mount_point) {
        return name.clone();
    }
    if entry.mount_point == "/" {
        return ROOT_LABEL.to_string();
    }
    if let Ok(canonical) = std::fs::canonicalize(&entry.device)
        && let Some(label) = labels.get(canonical.to_string_lossy().as_ref())
    {
        return label.clone();
    }
    entry
        .mount_point
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or(&entry.mount_point)
        .to_string()
}

fn statvfs_bytes(mount_point: &str) -> Result<(u64, u64)> {
    let stats = statvfs(mount_point).map_err(|source| CollectorError::Statvfs {
        mount: mount_point.to_string(),
        source,
    })?;
    let frag_size = stats.fragment_size();
    let free = stats.blocks_available() * frag_size;
    let total = stats.blocks() * frag_size;
    Ok((free, total))
}

/// /proc/diskstats keys entries by block device (e.g. "nvme0n1p2", "sda1", "dm-0"),
/// not by mount point, so mounts have to be resolved to their backing device name.
fn strip_partition_suffix(name: &str) -> String {
    // A device whose own name ends in a digit separates its partitions with a
    // "p", so trimming trailing digits would eat part of the device instead.
    if let Some(prefix) = P_SUFFIX_PREFIXES
        .iter()
        .find(|prefix| name.starts_with(**prefix))
    {
        let base = &name[prefix.len()..];
        if let Some(p_pos) = base.rfind('p') {
            let (whole, after) = base.split_at(p_pos);
            let digits = &after[1..];
            if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
                return format!("{prefix}{whole}");
            }
        }
        return name.to_string();
    }
    if name.starts_with("dm-") || name.starts_with("loop") || name.starts_with("md") {
        return name.to_string();
    }
    let trimmed = name.trim_end_matches(|c: char| c.is_ascii_digit());
    if !trimmed.is_empty() && trimmed.len() < name.len() {
        return trimmed.to_string();
    }
    name.to_string()
}

fn resolve_disk_device(device_field: &str) -> Option<String> {
    let canonical = std::fs::canonicalize(device_field).ok()?;
    let name = canonical.file_name()?.to_str()?;
    Some(strip_partition_suffix(name))
}

fn read_diskstats_sectors() -> Result<HashMap<String, u64>> {
    let content =
        std::fs::read_to_string(PROC_DISKSTATS).map_err(|source| CollectorError::Read {
            path: PROC_DISKSTATS,
            source,
        })?;
    Ok(parse_diskstats_sectors(&content))
}

/// Block device to sectors read plus written, the two halves of its throughput.
fn parse_diskstats_sectors(content: &str) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    for line in content.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 {
            continue;
        }
        let name = fields[2].to_string();
        let sectors_read: u64 = fields[5].parse().unwrap_or(0);
        let sectors_written: u64 = fields[9].parse().unwrap_or(0);
        out.insert(name, sectors_read + sectors_written);
    }
    out
}

async fn emit_mount_added(ctx: &CollectorContext, mount: &str) {
    with_vitals(ctx, async |iface_ref| {
        let _ = iface_ref.disk_mount_added(mount.to_string()).await;
    })
    .await;
}

async fn emit_mount_removed(ctx: &CollectorContext, mount: &str) {
    with_vitals(ctx, async |iface_ref| {
        let _ = iface_ref.disk_mount_removed(mount.to_string()).await;
    })
    .await;
}

async fn publish_label(ctx: &CollectorContext, mount: &str, label: String) {
    with_vitals(ctx, async |iface_ref| {
        let mut iface = iface_ref.get_mut().await;
        if iface.disk_labels.insert(mount.to_string(), label.clone()) == Some(label) {
            return;
        }
        let _ = iface.disk_labels_changed(iface_ref.signal_emitter()).await;
    })
    .await;
}

async fn emit_capacity_changed(ctx: &CollectorContext, mount: &str, free: u64, total: u64) {
    with_vitals(ctx, async |iface_ref| {
        {
            let mut iface = iface_ref.get_mut().await;
            iface.disk_capacity.insert(mount.to_string(), (free, total));
        }
        let _ = iface_ref
            .disk_capacity_updated(mount.to_string(), free, total)
            .await;
    })
    .await;
}

async fn emit_throughput_sampled(ctx: &CollectorContext, sample: HashMap<String, u64>) {
    with_vitals(ctx, async |iface_ref| {
        {
            let mut iface = iface_ref.get_mut().await;
            iface.disk_throughput.clone_from(&sample);
        }
        let _ = iface_ref.disk_throughput_sampled(sample).await;
    })
    .await;
}

pub async fn run_capacity(mut ctx: CollectorContext) {
    let mut cfg = ctx.config_rx.borrow().disk.clone();
    let mut interval = make_interval(cfg.capacity_interval_secs * 1000);
    let mut known: HashMap<String, (u64, u64)> = HashMap::new();

    loop {
        tokio::select! {
            _ = interval.tick() => {
                let mounts = match discover_mounts(&cfg) {
                    Ok(m) => m,
                    Err(e) => { warn!("disk capacity: mount discovery failed: {e}"); continue; }
                };
                let current: HashSet<String> = mounts.iter().map(|m| m.mount_point.clone()).collect();
                let labels = read_label_map();

                let removed: Vec<String> = known.keys().filter(|m| !current.contains(*m)).cloned().collect();
                for mount in removed {
                    known.remove(&mount);
                    ctx.history.lock().await.remove("disk_capacity", &mount);
                    emit_mount_removed(&ctx, &mount).await;
                }

                for m in &mounts {
                    match statvfs_bytes(&m.mount_point) {
                        Ok((free, total)) => {
                            publish_label(&ctx, &m.mount_point, resolve_label(&cfg, m, &labels)).await;
                            let is_new = !known.contains_key(&m.mount_point);
                            let threshold = cfg.capacity_change_threshold_bytes as f64;
                            let changed = known.get(&m.mount_point).is_none_or(|&(f, t)| {
                                t != total || crossed_threshold(Some(f as f64), free as f64, threshold)
                            });

                            let cap = buffer_capacity(cfg.capacity_retention_secs, cfg.capacity_interval_secs * 1000);
                            ctx.history.lock().await.push("disk_capacity", &m.mount_point, free as f64, cap);

                            if is_new {
                                emit_mount_added(&ctx, &m.mount_point).await;
                            }
                            if changed {
                                emit_capacity_changed(&ctx, &m.mount_point, free, total).await;
                                known.insert(m.mount_point.clone(), (free, total));
                            }
                        }
                        Err(e) => warn!("disk capacity: statvfs failed for {}: {e}", m.mount_point),
                    }
                }
            }
            Ok(()) = ctx.config_rx.changed() => {
                cfg = ctx.config_rx.borrow().disk.clone();
                interval = make_interval(cfg.capacity_interval_secs * 1000);
            }
            () = ctx.token.cancelled() => break,
        }
    }
}

pub async fn run_throughput(mut ctx: CollectorContext) {
    let mut cfg = ctx.config_rx.borrow().disk.clone();
    let mut interval = make_interval(cfg.throughput_interval_ms);
    let mut last_sectors: HashMap<String, u64> = HashMap::new();
    let mut last_tick = tokio::time::Instant::now();

    loop {
        tokio::select! {
            _ = interval.tick() => {
                let now = tokio::time::Instant::now();
                let elapsed = now.duration_since(last_tick).as_secs_f64().max(0.001);
                last_tick = now;

                let mounts = match discover_mounts(&cfg) {
                    Ok(m) => m,
                    Err(e) => { warn!("disk throughput: mount discovery failed: {e}"); continue; }
                };
                let stats = match read_diskstats_sectors() {
                    Ok(s) => s,
                    Err(e) => { warn!("disk throughput: {e}"); continue; }
                };

                let cap = buffer_capacity(cfg.throughput_retention_secs, cfg.throughput_interval_ms);
                let mut sample: HashMap<String, u64> = HashMap::new();
                for m in &mounts {
                    let Some(device_name) = resolve_disk_device(&m.device) else { continue };
                    let Some(&sectors) = stats.get(&device_name) else { continue };
                    let prev = last_sectors.insert(device_name, sectors);
                    let Some(prev_sectors) = prev else { continue };

                    let io_bps = bytes_per_sec(prev_sectors * SECTOR_SIZE, sectors * SECTOR_SIZE, elapsed);

                    ctx.history.lock().await.push("disk_throughput", &m.mount_point, io_bps as f64, cap);
                    sample.insert(m.mount_point.clone(), io_bps);
                }
                emit_throughput_sampled(&ctx, sample).await;
            }
            Ok(()) = ctx.config_rx.changed() => {
                cfg = ctx.config_rx.borrow().disk.clone();
                interval = make_interval(cfg.throughput_interval_ms);
            }
            () = ctx.token.cancelled() => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    #[test]
    fn strips_nvme_partition_suffix() {
        check!(strip_partition_suffix("nvme0n1p2") == "nvme0n1");
        check!(strip_partition_suffix("nvme0n1") == "nvme0n1");
    }

    #[test]
    fn strips_sd_partition_suffix() {
        check!(strip_partition_suffix("sda1") == "sda");
        check!(strip_partition_suffix("vda2") == "vda");
    }

    #[test]
    fn unescapes_udev_hex_sequences() {
        check!(unescape_udev("Storage") == "Storage");
        check!(unescape_udev(r"My\x20Disk") == "My Disk");
        check!(unescape_udev(r"a\x2db") == "a-b");
    }

    #[test]
    fn labels_fall_back_through_config_then_mount_segment() {
        let mut cfg = DiskConfig::default();
        let labels = HashMap::new();
        let storage = MountEntry {
            mount_point: "/mnt/storage".to_string(),
            device: "/dev/does-not-exist".to_string(),
        };
        let root = MountEntry {
            mount_point: "/".to_string(),
            device: "/dev/does-not-exist".to_string(),
        };

        check!(resolve_label(&cfg, &root, &labels) == ROOT_LABEL);
        check!(resolve_label(&cfg, &storage, &labels) == "storage");

        cfg.labels
            .insert("/mnt/storage".to_string(), "Bulk".to_string());
        check!(resolve_label(&cfg, &storage, &labels) == "Bulk");
    }

    #[test]
    fn leaves_device_mapper_and_loop_unchanged() {
        check!(strip_partition_suffix("dm-0") == "dm-0");
        check!(strip_partition_suffix("loop3") == "loop3");
    }

    /// An SD card or eMMC device ends in a digit of its own, so its partitions
    /// are `p`-separated the way NVMe's are.
    #[test]
    fn strips_mmc_partition_suffix() {
        check!(strip_partition_suffix("mmcblk0p1") == "mmcblk0");
        check!(strip_partition_suffix("mmcblk0") == "mmcblk0");
        check!(strip_partition_suffix("mmcblk1p12") == "mmcblk1");
    }

    #[test]
    fn leaves_a_whole_disk_alone() {
        check!(strip_partition_suffix("sda") == "sda");
        check!(strip_partition_suffix("nvme0n1p2") == "nvme0n1");
    }

    const MOUNTS: &str = concat!(
        "/dev/nvme0n1p2 / ext4 rw,relatime 0 0\n",
        "proc /proc proc rw,nosuid 0 0\n",
        "tmpfs /run tmpfs rw,nosuid 0 0\n",
        "/dev/sda1 /mnt/storage ext4 rw 0 0\n",
        "overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0\n",
        "malformed-line\n",
    );

    #[test]
    fn reads_a_mount_line_and_skips_what_is_not_one() {
        let mounts = parse_mounts(MOUNTS);
        check!(mounts.len() == 5);
        check!(
            mounts[0]
                == (
                    "/dev/nvme0n1p2".to_string(),
                    "/".to_string(),
                    "ext4".to_string()
                )
        );
    }

    #[test]
    fn auto_mode_keeps_real_volumes_and_drops_the_kernel_ones() {
        let cfg = DiskConfig::default();
        let selected: Vec<String> = select_mounts(parse_mounts(MOUNTS), &cfg)
            .into_iter()
            .map(|entry| entry.mount_point)
            .collect();
        check!(selected == vec!["/".to_string(), "/mnt/storage".to_string()]);
    }

    /// The overlay mounts a container leaves behind are what made the old
    /// extension's disk list unreadable, so they have to stay out.
    #[test]
    fn auto_mode_drops_container_overlays() {
        let selected = select_mounts(parse_mounts(MOUNTS), &DiskConfig::default());
        check!(
            !selected
                .iter()
                .any(|entry| entry.mount_point.contains("docker"))
        );
    }

    #[test]
    fn explicit_mode_takes_only_what_it_was_named() {
        let cfg = DiskConfig {
            mode: DiskMode::Explicit,
            mounts: vec!["/run".to_string()],
            ..Default::default()
        };
        let selected: Vec<String> = select_mounts(parse_mounts(MOUNTS), &cfg)
            .into_iter()
            .map(|entry| entry.mount_point)
            .collect();
        check!(selected == vec!["/run".to_string()]);
    }

    #[test]
    fn totals_the_sectors_a_device_read_and_wrote() {
        // Fields are: major minor name reads merged sectors_read ms writes merged sectors_written
        let stats = parse_diskstats_sectors(
            "259 0 nvme0n1 100 0 4000 50 200 0 6000 90 0 0 0\n   8 0 sda 1 2 3 4 5 6 7 8\n",
        );
        check!(stats.get("nvme0n1") == Some(&10_000));
        check!(stats.get("sda") == Some(&10));
    }

    #[test]
    fn skips_a_diskstats_line_it_cannot_use() {
        let stats = parse_diskstats_sectors("259 0 nvme0n1 100 0 4000\n\n");
        check!(stats.is_empty());
    }
}
