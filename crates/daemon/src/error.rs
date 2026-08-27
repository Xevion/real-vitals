use thiserror::Error;

#[derive(Debug, Error)]
pub enum CollectorError {
    #[error("failed to read {path}")]
    Read {
        path: &'static str,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse {path}: {reason}")]
    Parse { path: &'static str, reason: String },
    #[error("statvfs failed for {mount}")]
    Statvfs {
        mount: String,
        #[source]
        source: nix::Error,
    },
    #[error("netlink request failed")]
    Netlink(#[from] rtnetlink::Error),
}

pub type Result<T> = std::result::Result<T, CollectorError>;
