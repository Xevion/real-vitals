use std::collections::{HashMap, HashSet};

use futures_util::{StreamExt, TryStreamExt};
use netlink_packet_core::NetlinkPayload;
use netlink_packet_route::RouteNetlinkMessage;
use netlink_packet_route::link::{LinkAttribute, LinkMessage};
use rtnetlink::{MulticastGroup, new_connection, new_multicast_connection};
use tracing::warn;
use zbus::object_server::InterfaceRef;

use crate::config::{NetworkConfig, NetworkMode};
use crate::dbus::{Vitals, VitalsSignals};

use super::{CollectorContext, buffer_capacity, crossed_threshold, make_interval};

const VIRTUAL_PREFIXES: &[&str] = &["lo", "docker", "veth", "br-", "virbr", "tun", "tap"];
const SYS_CLASS_NET: &str = "/sys/class/net";

/// Named VPN and overlay drivers, matched by interface-name prefix.
const OVERLAY_NAMES: &[(&str, &str)] = &[
    ("tailscale", "Tailscale"),
    ("zt", "ZeroTier"),
    ("wg", "WireGuard"),
    ("proton", "ProtonVPN"),
    ("nordlynx", "NordVPN"),
];

/// ARPHRD constants from linux/if_arp.h.
const ARPHRD_ETHER: &str = "1";
const ARPHRD_NONE: &str = "65534";

fn passes_filter(name: &str, cfg: &NetworkConfig) -> bool {
    match cfg.mode {
        NetworkMode::Allowlist => cfg.interfaces.iter().any(|i| i == name),
        NetworkMode::Auto => name != "lo" && !VIRTUAL_PREFIXES.iter().any(|p| name.starts_with(p)),
    }
}

fn sysfs_attr(name: &str, attr: &str) -> Option<String> {
    std::fs::read_to_string(format!("{SYS_CLASS_NET}/{name}/{attr}"))
        .ok()
        .map(|s| s.trim().to_string())
}

/// An adapter that is switched off reports "down"; "unknown" is what tunnel
/// drivers report while working, so only "down" counts as inactive.
fn is_active(name: &str) -> bool {
    sysfs_attr(name, "operstate")
        .map(|state| state != "down")
        .unwrap_or(true)
}

fn is_wireless(name: &str) -> bool {
    std::path::Path::new(&format!("{SYS_CLASS_NET}/{name}/wireless")).exists()
}

/// Display name for an interface: config override, then a known overlay driver,
/// then the link type. Falls back to the kernel name when nothing matches.
fn classify(name: &str, cfg: &NetworkConfig) -> String {
    if let Some(label) = cfg.labels.get(name) {
        return label.clone();
    }
    if let Some((_, label)) = OVERLAY_NAMES
        .iter()
        .find(|(prefix, _)| name.starts_with(prefix))
    {
        return (*label).to_string();
    }
    if is_wireless(name) {
        return "Wi-Fi".to_string();
    }
    match sysfs_attr(name, "type").as_deref() {
        Some(ARPHRD_ETHER) => "Ethernet".to_string(),
        Some(ARPHRD_NONE) => "VPN".to_string(),
        _ => name.to_string(),
    }
}

fn link_name(link: &LinkMessage) -> Option<String> {
    link.attributes.iter().find_map(|attr| match attr {
        LinkAttribute::IfName(name) => Some(name.clone()),
        _ => None,
    })
}

async fn poll_stats(
    handle: &rtnetlink::Handle,
) -> Result<Vec<(String, u64, u64)>, rtnetlink::Error> {
    let mut links = handle.link().get().execute();
    let mut out = Vec::new();
    while let Some(msg) = links.try_next().await? {
        let mut name = None;
        let mut rx = None;
        let mut tx = None;
        for attr in msg.attributes {
            match attr {
                LinkAttribute::IfName(n) => name = Some(n),
                LinkAttribute::Stats64(s) => {
                    rx = Some(s.rx_bytes);
                    tx = Some(s.tx_bytes);
                }
                _ => {}
            }
        }
        if let (Some(name), Some(rx), Some(tx)) = (name, rx, tx) {
            out.push((name, rx, tx));
        }
    }
    Ok(out)
}

/// Runs `f` against the exported Vitals interface; a no-op once it is gone.
async fn with_vitals(ctx: &CollectorContext, f: impl AsyncFnOnce(InterfaceRef<Vitals>)) {
    if let Ok(iface_ref) = ctx
        .connection
        .object_server()
        .interface::<_, Vitals>(crate::dbus::OBJECT_PATH)
        .await
    {
        f(iface_ref).await;
    }
}

async fn emit_iface_added(ctx: &CollectorContext, name: &str) {
    with_vitals(ctx, async |iface_ref| {
        let _ = iface_ref.net_interface_added(name.to_string()).await;
    })
    .await;
}

async fn emit_iface_removed(ctx: &CollectorContext, name: &str) {
    with_vitals(ctx, async |iface_ref| {
        let _ = iface_ref.net_interface_removed(name.to_string()).await;
    })
    .await;
}

fn should_show(name: &str, cfg: &NetworkConfig) -> bool {
    passes_filter(name, cfg) && (!cfg.hide_inactive || is_active(name))
}

/// Publishes an interface's display name the first time it is seen. Classifying
/// reads sysfs, so the result is cached and only re-derived when config changes.
async fn ensure_label(
    ctx: &CollectorContext,
    labels: &mut HashMap<String, String>,
    name: &str,
    cfg: &NetworkConfig,
) {
    if labels.contains_key(name) {
        return;
    }
    let label = classify(name, cfg);
    labels.insert(name.to_string(), label.clone());
    with_vitals(ctx, async |iface_ref| {
        let mut iface = iface_ref.get_mut().await;
        if iface.net_labels.insert(name.to_string(), label.clone()) == Some(label) {
            return;
        }
        let _ = iface.net_labels_changed(iface_ref.signal_emitter()).await;
    })
    .await;
}

async fn forget_interface(ctx: &CollectorContext, name: &str) {
    with_vitals(ctx, async |iface_ref| {
        {
            let mut iface = iface_ref.get_mut().await;
            iface.net_interfaces.remove(name);
            iface.net_labels.remove(name);
        }
        let _ = iface_ref.net_interface_removed(name.to_string()).await;
    })
    .await;
}

async fn emit_net_changed(ctx: &CollectorContext, name: &str, rx_bps: u64, tx_bps: u64) {
    with_vitals(ctx, async |iface_ref| {
        {
            let mut iface = iface_ref.get_mut().await;
            iface
                .net_interfaces
                .insert(name.to_string(), (rx_bps, tx_bps));
        }
        let _ = iface_ref
            .net_changed(name.to_string(), rx_bps, tx_bps)
            .await;
    })
    .await;
}

/// Drops every per-interface record the collector holds. Announcing the removal
/// is the caller's job: a vanished link and a deleted one report differently.
async fn evict(
    ctx: &CollectorContext,
    name: &str,
    last_bytes: &mut HashMap<String, (u64, u64)>,
    last_emitted: &mut HashMap<String, (u64, u64)>,
    labels: &mut HashMap<String, String>,
) {
    last_bytes.remove(name);
    last_emitted.remove(name);
    labels.remove(name);
    let mut history = ctx.history.lock().await;
    history.remove("net_rx", name);
    history.remove("net_tx", name);
}

pub async fn run(mut ctx: CollectorContext) {
    let mut cfg = ctx.config_rx.borrow().network.clone();
    let mut interval = make_interval(cfg.interval_ms);

    let (conn, handle, _) = match new_connection() {
        Ok(c) => c,
        Err(e) => {
            warn!("network collector: failed to open netlink connection: {e}");
            return;
        }
    };
    tokio::spawn(conn);

    let (mconn, _mhandle, mut link_events) = match new_multicast_connection(&[MulticastGroup::Link])
    {
        Ok(c) => c,
        Err(e) => {
            warn!("network collector: failed to open netlink multicast connection: {e}");
            return;
        }
    };
    tokio::spawn(mconn);

    let mut known: HashSet<String> = HashSet::new();
    let mut last_bytes: HashMap<String, (u64, u64)> = HashMap::new();
    let mut last_emitted: HashMap<String, (u64, u64)> = HashMap::new();
    let mut labels: HashMap<String, String> = HashMap::new();
    let mut last_tick = tokio::time::Instant::now();

    // Silent initial scan: a fresh proxy connection reads current state from the
    // NetInterfaces property directly, so no Added signal is needed for these.
    if let Ok(stats) = poll_stats(&handle).await {
        for (name, ..) in &stats {
            if should_show(name, &cfg) {
                ensure_label(&ctx, &mut labels, name, &cfg).await;
                known.insert(name.clone());
            }
        }
    }

    loop {
        tokio::select! {
            _ = interval.tick() => {
                let now = tokio::time::Instant::now();
                let elapsed = now.duration_since(last_tick).as_secs_f64().max(0.001);
                last_tick = now;

                match poll_stats(&handle).await {
                    Ok(stats) => {
                        let visible: HashSet<String> =
                            stats.iter().map(|(n, ..)| n).filter(|n| should_show(n, &cfg)).cloned().collect();

                        // An adapter switched off mid-session stops being visible
                        // without ever emitting DelLink, so diff every tick.
                        let gone: Vec<String> = known.difference(&visible).cloned().collect();
                        for name in gone {
                            known.remove(&name);
                            evict(&ctx, &name, &mut last_bytes, &mut last_emitted, &mut labels).await;
                            forget_interface(&ctx, &name).await;
                        }

                        for (name, rx, tx) in stats {
                            if !visible.contains(&name) {
                                continue;
                            }
                            ensure_label(&ctx, &mut labels, &name, &cfg).await;
                            if known.insert(name.clone()) {
                                emit_iface_added(&ctx, &name).await;
                            }
                            let (rx_bps, tx_bps) = match last_bytes.insert(name.clone(), (rx, tx)) {
                                Some((prev_rx, prev_tx)) => (
                                    (rx.saturating_sub(prev_rx) as f64 / elapsed) as u64,
                                    (tx.saturating_sub(prev_tx) as f64 / elapsed) as u64,
                                ),
                                None => (0, 0),
                            };

                            let cap = buffer_capacity(cfg.history_retention_secs, cfg.interval_ms);
                            {
                                let mut history = ctx.history.lock().await;
                                history.push("net_rx", &name, rx_bps as f64, cap);
                                history.push("net_tx", &name, tx_bps as f64, cap);
                            }

                            let last = last_emitted.get(&name).copied();
                            let threshold = cfg.change_threshold_bps as f64;
                            let changed = crossed_threshold(last.map(|(lr, _)| lr as f64), rx_bps as f64, threshold)
                                || crossed_threshold(last.map(|(_, lt)| lt as f64), tx_bps as f64, threshold);
                            if changed {
                                emit_net_changed(&ctx, &name, rx_bps, tx_bps).await;
                                last_emitted.insert(name, (rx_bps, tx_bps));
                            }
                        }
                    }
                    Err(e) => warn!("network stats poll failed: {e}"),
                }
            }
            Some((message, _)) = link_events.next() => {
                if let NetlinkPayload::InnerMessage(inner) = message.payload {
                    match inner {
                        RouteNetlinkMessage::NewLink(link) => {
                            if let Some(name) = link_name(&link)
                                && should_show(&name, &cfg) && known.insert(name.clone()) {
                                    ensure_label(&ctx, &mut labels, &name, &cfg).await;
                                    emit_iface_added(&ctx, &name).await;
                                }
                        }
                        RouteNetlinkMessage::DelLink(link) => {
                            if let Some(name) = link_name(&link)
                                && known.remove(&name) {
                                    evict(&ctx, &name, &mut last_bytes, &mut last_emitted, &mut labels).await;
                                    emit_iface_removed(&ctx, &name).await;
                                }
                        }
                        _ => {}
                    }
                }
            }
            Ok(()) = ctx.config_rx.changed() => {
                cfg = ctx.config_rx.borrow().network.clone();
                interval = make_interval(cfg.interval_ms);
                // Overrides may have changed, so let the next tick reclassify.
                labels.clear();
            }
            () = ctx.token.cancelled() => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    fn cfg_auto() -> NetworkConfig {
        NetworkConfig {
            mode: NetworkMode::Auto,
            ..Default::default()
        }
    }

    #[test]
    fn auto_mode_excludes_virtual_interfaces() {
        let cfg = cfg_auto();
        check!(!passes_filter("lo", &cfg));
        check!(!passes_filter("docker0", &cfg));
        check!(!passes_filter("veth3f2a1b", &cfg));
        check!(!passes_filter("br-9a8b7c", &cfg));
    }

    #[test]
    fn auto_mode_includes_physical_interfaces() {
        let cfg = cfg_auto();
        check!(passes_filter("eno1", &cfg));
        check!(passes_filter("wlan0", &cfg));
    }

    #[test]
    fn classify_maps_overlay_drivers_and_honours_overrides() {
        let mut cfg = cfg_auto();
        check!(classify("tailscale0", &cfg) == "Tailscale");
        check!(classify("wg0", &cfg) == "WireGuard");

        cfg.labels
            .insert("tailscale0".to_string(), "Tailnet".to_string());
        check!(classify("tailscale0", &cfg) == "Tailnet");
    }

    #[test]
    fn classify_falls_back_to_the_kernel_name() {
        check!(classify("nonexistent0", &cfg_auto()) == "nonexistent0");
    }

    #[test]
    fn allowlist_mode_only_includes_named_interfaces() {
        let cfg = NetworkConfig {
            mode: NetworkMode::Allowlist,
            interfaces: vec!["eno1".to_string()],
            ..Default::default()
        };
        check!(passes_filter("eno1", &cfg));
        check!(!passes_filter("wlan0", &cfg));
    }
}
