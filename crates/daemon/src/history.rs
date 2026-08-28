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

    /// Capacity is read once, when the buffer is created. A config reload that
    /// widens retention only takes effect for keys that appear after it.
    #[test]
    fn a_later_capacity_does_not_resize_an_existing_buffer() {
        let mut store = HistoryStore::new();
        store.push("cpu", "total", 0.0, 2);
        for i in 1..5 {
            store.push("cpu", "total", i as f64, 100);
        }
        check!(store.get("cpu", "total").len() == 2);
    }

    #[test]
    fn keys_and_categories_are_separate_namespaces() {
        let mut store = HistoryStore::new();
        store.push("net_rx", "wlan0", 1.0, 4);
        store.push("net_tx", "wlan0", 2.0, 4);
        store.push("net_rx", "eth0", 3.0, 4);

        let values = |category, key| -> Vec<f64> {
            store
                .get(category, key)
                .into_iter()
                .map(|(_, v)| v)
                .collect()
        };
        check!(values("net_rx", "wlan0") == vec![1.0]);
        check!(values("net_tx", "wlan0") == vec![2.0]);
        check!(values("net_rx", "eth0") == vec![3.0]);
    }

    #[test]
    fn removing_one_key_leaves_the_rest_of_its_category() {
        let mut store = HistoryStore::new();
        store.push("net_rx", "wlan0", 1.0, 4);
        store.push("net_rx", "eth0", 2.0, 4);
        store.remove("net_rx", "eth0");

        check!(store.get("net_rx", "wlan0").len() == 1);
        check!(store.get("net_rx", "eth0").is_empty());
    }

    /// Samples carry a millisecond stamp so a plot plots against time; a whole
    /// second would collapse ten samples from a 100ms collector onto one point.
    #[test]
    fn samples_are_stamped_in_the_order_they_arrived() {
        let mut store = HistoryStore::new();
        store.push("cpu", "total", 1.0, 4);
        store.push("cpu", "total", 2.0, 4);

        let samples = store.get("cpu", "total");
        check!(samples.len() == 2);
        check!(samples[0].0 <= samples[1].0);
        check!(samples[0].0 > 1_600_000_000_000);
    }
}
