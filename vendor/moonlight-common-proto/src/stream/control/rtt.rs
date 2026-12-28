use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const WINDOW: Duration = Duration::from_secs(30);
const MAX_AGE: Duration = Duration::from_secs(3);
const MAX_SAMPLES: usize = 65_536;

/// Per-peer control command timings. Only the deviation uses transport smoothing.
#[derive(Clone, Copy, Debug)]
pub struct ControlRtt {
    pub latest: Duration,
    pub deviation: Duration,
    pub median: Duration,
    pub p95: Duration,
}

#[derive(Debug, Default)]
pub(crate) struct AckWindow(VecDeque<(Instant, Duration)>);

impl AckWindow {
    pub fn record(&mut self, now: Instant, rtt: Duration) {
        while self.0.len() >= MAX_SAMPLES
            || self
                .0
                .front()
                .is_some_and(|(t, _)| now.duration_since(*t) >= WINDOW)
        {
            self.0.pop_front();
        }
        self.0.push_back((now, rtt));
    }

    pub fn snapshot(&self, now: Instant, deviation: Duration) -> Option<ControlRtt> {
        let &(last, latest) = self.0.back()?;
        if now.duration_since(last) >= MAX_AGE {
            return None;
        }
        // Selection runs only at stats publication, never in the ACK path.
        let mut values: Vec<_> = self
            .0
            .iter()
            .rev()
            .take_while(|(t, _)| now.duration_since(*t) < WINDOW)
            .map(|(_, rtt)| *rtt)
            .collect();
        let n = values.len();
        let p95 = *values.select_nth_unstable((95 * n).div_ceil(100) - 1).1;
        let (lower, mid, _) = values.select_nth_unstable(n / 2);
        let median = if n.is_multiple_of(2) {
            (*lower.iter().max()? + *mid) / 2
        } else {
            *mid
        };
        Some(ControlRtt {
            latest,
            deviation,
            median,
            p95,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rolling_submillisecond_ack_distribution() {
        let mut window = AckWindow::default();
        let now = Instant::now();
        window.record(now, Duration::from_millis(8));
        let later = now + WINDOW;
        for us in 101..=120 {
            window.record(later, Duration::from_micros(us));
        }
        let sample = window.snapshot(later, Duration::ZERO).unwrap();
        assert_eq!(sample.latest, Duration::from_micros(120));
        assert_eq!(sample.median, Duration::from_nanos(110_500));
        assert_eq!(sample.p95, Duration::from_micros(119));
        assert!(window.snapshot(later + MAX_AGE, Duration::ZERO).is_none());
    }
}
