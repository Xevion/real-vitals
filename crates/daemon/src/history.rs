use std::collections::{HashMap, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds, not seconds: collectors sample as fast as every 100ms, and a
/// whole-second stamp would collapse ten samples onto one x position.
fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct RingBuffer {
    capacity: usize,
    samples: VecDeque<(u64, f64)>,
}

impl RingBuffer {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            samples: VecDeque::with_capacity(capacity.max(1)),
        }
    }

    fn push(&mut self, value: f64) {
        if self.samples.len() >= self.capacity {
            self.samples.pop_front();
        }
        self.samples.push_back((now_unix(), value));
    }

    fn as_vec(&self) -> Vec<(u64, f64)> {
        self.samples.iter().copied().collect()
    }
}

/// Per-category, per-key ring buffers backing sparkline history. Retention is
/// fixed at buffer creation from the config in effect at the time; a later
/// config reload only changes retention for keys created after the reload.
#[derive(Default)]
pub struct HistoryStore {
    buffers: HashMap<String, HashMap<String, RingBuffer>>,
}

impl HistoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, category: &str, key: &str, value: f64, capacity: usize) {
        // Fast path: skip allocating owned keys once the buffer already exists.
        if let Some(buffer) = self
            .buffers
            .get_mut(category)
            .and_then(|keys| keys.get_mut(key))
        {
            buffer.push(value);
            return;
        }
        self.buffers
            .entry(category.to_string())
            .or_default()
            .entry(key.to_string())
            .or_insert_with(|| RingBuffer::new(capacity))
            .push(value);
    }

    pub fn get(&self, category: &str, key: &str) -> Vec<(u64, f64)> {
        self.buffers
            .get(category)
            .and_then(|keys| keys.get(key))
            .map(RingBuffer::as_vec)
            .unwrap_or_default()
    }

    pub fn remove(&mut self, category: &str, key: &str) {
        if let Some(keys) = self.buffers.get_mut(category) {
            keys.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use assert2::check;

    use super::*;

    #[test]
    fn ring_buffer_evicts_oldest_past_capacity() {
        let mut store = HistoryStore::new();
        for i in 0..5 {
            store.push("cpu", "total", i as f64, 3);
        }
        let values: Vec<f64> = store
            .get("cpu", "total")
            .into_iter()
            .map(|(_, v)| v)
            .collect();
        check!(values == vec![2.0, 3.0, 4.0]);
    }

    #[test]
    fn missing_key_returns_empty() {
        let store = HistoryStore::new();
        check!(store.get("cpu", "total").is_empty());
    }

    #[test]
    fn remove_drops_buffer() {
        let mut store = HistoryStore::new();
        store.push("disk_capacity", "/", 1.0, 4);
        store.remove("disk_capacity", "/");
        check!(store.get("disk_capacity", "/").is_empty());
    }
}
