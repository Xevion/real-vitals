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
    use rstest::{fixture, rstest};

    use super::*;

    #[fixture]
    fn store() -> HistoryStore {
        HistoryStore::new()
    }

    fn values(store: &HistoryStore, category: &str, key: &str) -> Vec<f64> {
        store
            .get(category, key)
            .into_iter()
            .map(|(_, value)| value)
            .collect()
    }

    #[rstest]
    #[case::room_to_spare(10, vec![0.0, 1.0, 2.0, 3.0, 4.0])]
    #[case::exactly_full(5, vec![0.0, 1.0, 2.0, 3.0, 4.0])]
    #[case::the_oldest_fall_out(3, vec![2.0, 3.0, 4.0])]
    #[case::a_capacity_of_zero_still_holds_one(0, vec![4.0])]
    fn a_buffer_keeps_its_newest_samples(
        mut store: HistoryStore,
        #[case] capacity: usize,
        #[case] expected: Vec<f64>,
    ) {
        for i in 0..5 {
            store.push("cpu", "total", f64::from(i), capacity);
        }
        check!(values(&store, "cpu", "total") == expected);
    }

    #[rstest]
    fn a_key_that_was_never_pushed_reads_as_empty(store: HistoryStore) {
        check!(store.get("cpu", "total").is_empty());
    }

    /// Capacity is read once, when the buffer is created. A config reload that
    /// widens retention only takes effect for keys that appear after it.
    #[rstest]
    fn a_later_capacity_does_not_resize_an_existing_buffer(mut store: HistoryStore) {
        store.push("cpu", "total", 0.0, 2);
        for i in 1..5 {
            store.push("cpu", "total", f64::from(i), 100);
        }
        check!(store.get("cpu", "total").len() == 2);
    }

    #[rstest]
    fn keys_and_categories_are_separate_namespaces(mut store: HistoryStore) {
        store.push("net_rx", "wlan0", 1.0, 4);
        store.push("net_tx", "wlan0", 2.0, 4);
        store.push("net_rx", "eth0", 3.0, 4);

        check!(values(&store, "net_rx", "wlan0") == vec![1.0]);
        check!(values(&store, "net_tx", "wlan0") == vec![2.0]);
        check!(values(&store, "net_rx", "eth0") == vec![3.0]);
    }

    #[rstest]
    fn removing_one_key_leaves_the_rest_of_its_category(mut store: HistoryStore) {
        store.push("net_rx", "wlan0", 1.0, 4);
        store.push("net_rx", "eth0", 2.0, 4);
        store.remove("net_rx", "eth0");

        check!(store.get("net_rx", "wlan0").len() == 1);
        check!(store.get("net_rx", "eth0").is_empty());
    }

    #[rstest]
    fn removing_a_key_that_is_not_there_is_harmless(mut store: HistoryStore) {
        store.remove("net_rx", "eth0");
        store.push("net_rx", "eth0", 1.0, 4);
        store.remove("disk_capacity", "/");
        check!(store.get("net_rx", "eth0").len() == 1);
    }

    /// Samples carry a millisecond stamp so a plot plots against time; a whole
    /// second would collapse ten samples from a 100ms collector onto one point.
    #[rstest]
    fn samples_are_stamped_in_the_order_they_arrived(mut store: HistoryStore) {
        store.push("cpu", "total", 1.0, 4);
        store.push("cpu", "total", 2.0, 4);

        let samples = store.get("cpu", "total");
        check!(samples.len() == 2);
        check!(samples[0].0 <= samples[1].0);
        check!(samples[0].0 > 1_600_000_000_000);
    }
}
