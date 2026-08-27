use std::collections::{HashMap, HashSet};

use futures_util::{StreamExt, TryStreamExt};
use netlink_packet_core::NetlinkPayload;
use netlink_packet_route::RouteNetlinkMessage;
use netlink_packet_route::link::{LinkAttribute, LinkMessage};
use rtnetlink::{MulticastGroup, new_connection, new_multicast_connection};
use tracing::warn;

use crate::config::{NetworkConfig, NetworkMode};
use crate::dbus::{Vitals, VitalsSignals};

use super::{CollectorContext, buffer_capacity, make_interval};

const VIRTUAL_PREFIXES: &[&str] = &["lo", "docker", "veth", "br-", "virbr", "tun", "tap"];

fn passes_filter(name: &str, cfg: &NetworkConfig) -> bool {
    match cfg.mode {
        NetworkMode::Allowlist => cfg.interfaces.iter().any(|i| i == name),
        NetworkMode::Auto => name != "lo" && !VIRTUAL_PREFIXES.iter().any(|p| name.starts_with(p)),
    }
}

fn link_name(link: &LinkMessage) -> Option<String> {
    link.attributes.iter().find_map(|attr| match attr {
        LinkAttribute::IfName(name) => Some(name.clone()),
        _ => None,
    })
}

async fn poll_stats(handle: &rtnetlink::Handle) -> Result<Vec<(String, u64, u64)>, rtnetlink::Error> {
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

async fn emit_iface_added(ctx: &CollectorContext, name: &str) {
    if let Ok(iface_ref) = ctx.connection.object_server().interface::<_, Vitals>(crate::dbus::OBJECT_PATH).await {
        let _ = iface_ref.net_interface_added(name.to_string()).await;
    }
}

async fn emit_iface_removed(ctx: &CollectorContext, name: &str) {
    if let Ok(iface_ref) = ctx.connection.object_server().interface::<_, Vitals>(crate::dbus::OBJECT_PATH).await {
        let _ = iface_ref.net_interface_removed(name.to_string()).await;
    }
}

async fn emit_net_changed(ctx: &CollectorContext, name: &str, rx_bps: u64, tx_bps: u64) {
    if let Ok(iface_ref) = ctx.connection.object_server().interface::<_, Vitals>(crate::dbus::OBJECT_PATH).await {
        {
            let mut iface = iface_ref.get_mut().await;
            iface.net_interfaces.insert(name.to_string(), (rx_bps, tx_bps));
        }
        let _ = iface_ref.net_changed(name.to_string(), rx_bps, tx_bps).await;
    }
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

    let (mconn, _mhandle, mut link_events) = match new_multicast_connection(&[MulticastGroup::Link]) {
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
    let mut last_tick = tokio::time::Instant::now();

    // Silent initial scan: a fresh proxy connection reads current state from the
    // NetInterfaces property directly, so no Added signal is needed for these.
    if let Ok(stats) = poll_stats(&handle).await {
        for (name, ..) in &stats {
            if passes_filter(name, &cfg) {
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
                        for (name, rx, tx) in stats {
                            if !passes_filter(&name, &cfg) {
                                continue;
                            }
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
                            let changed = match last {
                                None => true,
                                Some((lr, lt)) => {
                                    rx_bps.abs_diff(lr) >= cfg.change_threshold_bps || tx_bps.abs_diff(lt) >= cfg.change_threshold_bps
                                }
                            };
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
                                && passes_filter(&name, &cfg) && known.insert(name.clone()) {
                                    emit_iface_added(&ctx, &name).await;
                                }
                        }
                        RouteNetlinkMessage::DelLink(link) => {
                            if let Some(name) = link_name(&link)
                                && known.remove(&name) {
                                    last_bytes.remove(&name);
                                    last_emitted.remove(&name);
                                    {
                                        let mut history = ctx.history.lock().await;
                                        history.remove("net_rx", &name);
                                        history.remove("net_tx", &name);
                                    }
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
