use std::{future::pending, sync::Arc, time::Duration};

use moonlight_common::proto::stream::control::stream::ControlRtt;
use rtc::data_channel::RTCDataChannelState;
use tokio::{
    select,
    sync::watch,
    task::JoinHandle,
    time::{Interval, MissedTickBehavior, interval},
};
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use crate::api::bindings::RelayRtt;

pub(super) const LABEL: &str = "moonlight.stats.v1";

#[derive(Clone, Copy, serde::Serialize)]
struct Sample {
    #[serde(flatten)]
    rtt: RelayRtt,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_processing_ms: Option<f64>,
}

#[derive(Default)]
struct FrameTimings {
    total: Duration,
    count: u32,
}

impl FrameTimings {
    fn record(&mut self, latency: Option<Duration>) {
        if let Some(latency) = latency {
            self.total = self.total.saturating_add(latency);
            self.count = self.count.saturating_add(1);
        }
    }

    fn finish(&mut self, rtt: Option<ControlRtt>) -> Option<Sample> {
        // Discard this interval even when the control peer has no RTT estimate.
        let Self { total, count } = std::mem::take(self);
        Some(Sample {
            rtt: rtt?.into(),
            host_processing_ms: (count > 0)
                .then(|| total.as_micros() as f64 / (1000.0 * f64::from(count))),
        })
    }
}

/// One optional subscription per peer. Channel I/O stays off the media loop.
pub(super) struct StatsChannel {
    clock: Interval,
    frames: FrameTimings,
    latest: watch::Sender<Option<Sample>>,
    worker: JoinHandle<()>,
}

impl StatsChannel {
    pub(super) fn new(channel: Arc<dyn DataChannel>) -> Self {
        let (latest, mut samples) = watch::channel(None);
        let mut clock = interval(Duration::from_secs(1));
        clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let worker = tokio::spawn(async move {
            loop {
                select! {
                    event = channel.poll() => match event {
                        None | Some(DataChannelEvent::OnClose | DataChannelEvent::OnClosing
                            | DataChannelEvent::OnError) => break,
                        // Drain events. Incoming data never enters the input protocol.
                        _ => {}
                    },
                    changed = samples.changed() => {
                        if changed.is_err() {
                            break;
                        }
                        let Some(sample) = *samples.borrow_and_update() else { continue };
                        if matches!(channel.ready_state().await, Ok(RTCDataChannelState::Open))
                            && matches!(channel.outstanding_bytes().await, Ok(0))
                            && let Ok(text) = serde_json::to_string(&sample)
                        {
                            let _ = channel.try_send_text(&text).await;
                        }
                    }
                }
            }
        });
        Self {
            clock,
            frames: FrameTimings::default(),
            latest,
            worker,
        }
    }

    pub(super) async fn tick(subscription: &mut Option<Self>) {
        if let Some(stats) = subscription {
            if !stats.latest.is_closed() {
                stats.clock.tick().await;
                return;
            }
            *subscription = None;
        }
        pending().await
    }

    pub(super) fn record_frame(&mut self, latency: Option<Duration>) {
        self.frames.record(latency);
    }

    pub(super) fn publish(&mut self, rtt: Option<ControlRtt>) {
        if let Some(sample) = self.frames.finish(rtt) {
            self.latest.send_replace(Some(sample));
        }
    }
}

impl Drop for StatsChannel {
    fn drop(&mut self) {
        // A quick disable/re-enable can announce the replacement before OnClose.
        self.worker.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    #[test]
    fn empty_interval_omits_host_processing() {
        let sample = FrameTimings::default().finish(Some(ControlRtt {
            latest: Duration::from_micros(123),
            deviation: Duration::ZERO,
            median: Duration::from_micros(109),
            p95: Duration::from_micros(276),
        }));
        assert_eq!(
            serde_json::to_value(sample).ok(),
            Some(serde_json::json!({
                "rtt_ms": 0.123, "rtt_variance_ms": 0.0, "rtt_median_ms": 0.109, "rtt_p95_ms": 0.276,
            }))
        );
    }

    #[test]
    fn averages_only_reported_frames_and_resets_on_every_tick() {
        let mut frames = FrameTimings::default();
        let rtt = Some(ControlRtt {
            latest: Duration::from_millis(7),
            deviation: Duration::from_millis(2),
            median: Duration::from_millis(6),
            p95: Duration::from_millis(10),
        });
        frames.record(Some(Duration::from_micros(1_200)));
        frames.record(None);
        frames.record(Some(Duration::from_micros(2_300)));
        assert_eq!(
            serde_json::to_value(frames.finish(rtt)).ok(),
            Some(serde_json::json!({
                "rtt_ms": 7.0, "rtt_variance_ms": 2.0, "rtt_median_ms": 6.0,
                "rtt_p95_ms": 10.0, "host_processing_ms": 1.75,
            }))
        );
        frames.record(None);
        assert!(matches!(
            frames.finish(rtt),
            Some(Sample {
                host_processing_ms: None,
                ..
            })
        ));
        frames.record(Some(Duration::from_millis(8)));
        assert!(frames.finish(None).is_none());
        assert!(matches!(
            frames.finish(rtt),
            Some(Sample {
                host_processing_ms: None,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn only_latest_sample_survives_and_close_disables_sampling() {
        let (latest, mut samples) = watch::channel(None);
        let (guard, stopped) = tokio::sync::oneshot::channel::<()>();
        let mut stats = StatsChannel {
            clock: interval(Duration::from_secs(1)),
            frames: FrameTimings::default(),
            latest,
            worker: tokio::spawn(async move {
                let _guard = guard;
                pending().await
            }),
        };
        for ms in [25, 30] {
            stats.publish(Some(ControlRtt {
                latest: Duration::from_millis(ms),
                deviation: Duration::ZERO,
                median: Duration::from_millis(25),
                p95: Duration::from_millis(ms),
            }));
        }
        assert_eq!(
            samples.borrow_and_update().map(|s| s.rtt.rtt_ms),
            Some(30.0)
        );
        assert!(matches!(samples.has_changed(), Ok(false)));

        drop(samples);
        let mut subscription = Some(stats);
        assert!(
            StatsChannel::tick(&mut subscription)
                .now_or_never()
                .is_none()
        );
        assert!(subscription.is_none());
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), stopped).await,
            Ok(Err(_))
        ));
    }
}
