mod collectors;
mod config;
mod dbus;
mod error;
mod history;

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, watch};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use tracing::info;
use tracing_subscriber::EnvFilter;
use zbus::connection::Builder;

use collectors::{CollectorContext, cpu, disk, memory, network};
use dbus::Vitals;
use history::HistoryStore;

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let config_path = config::default_config_path();
    let initial_config = config::load(&config_path).unwrap_or_else(|e| {
        tracing::warn!(
            "failed to load config from {}: {e}, using defaults",
            config_path.display()
        );
        config::Config::default()
    });

    let history = Arc::new(Mutex::new(HistoryStore::new()));
    let (config_tx, config_rx) = watch::channel(initial_config.clone());

    let vitals = Vitals::new(
        &initial_config,
        history.clone(),
        config_path.clone(),
        config_tx,
    );
    let connection = Builder::session()?
        .name(dbus::SERVICE_NAME)?
        .serve_at(dbus::OBJECT_PATH, vitals)?
        .build()
        .await?;

    info!(
        "real-vitalsd running as {} at {}",
        dbus::SERVICE_NAME,
        dbus::OBJECT_PATH
    );

    let token = CancellationToken::new();
    let tracker = TaskTracker::new();

    let ctx = CollectorContext {
        connection,
        history,
        config_rx,
        token: token.clone(),
    };

    tracker.spawn(cpu::run(ctx.clone()));
    tracker.spawn(memory::run(ctx.clone()));
    tracker.spawn(network::run(ctx.clone()));
    tracker.spawn(disk::run_capacity(ctx.clone()));
    tracker.spawn(disk::run_throughput(ctx));

    wait_for_shutdown_signal().await;
    info!("shutdown signal received, stopping collectors");

    token.cancel();
    tracker.close();
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, tracker.wait())
        .await
        .is_err()
    {
        tracing::warn!("collectors did not shut down within {SHUTDOWN_TIMEOUT:?}, exiting anyway");
    }

    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm =
            signal(SignalKind::terminate()).expect("failed to install SIGTERM handler");
        let mut sigint = signal(SignalKind::interrupt()).expect("failed to install SIGINT handler");
        tokio::select! {
            _ = sigterm.recv() => {}
            _ = sigint.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
