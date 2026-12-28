use std::{sync::Arc, time::Duration};

use bytes::Bytes;
use moonlight_common::{tokio::MoonlightStream, types::audio::AudioFrame};
use rtc::{
    media_stream::MediaStreamTrack,
    rtp::{
        Header, Packet,
        extension::{HeaderExtension, playout_delay_extension::PlayoutDelayExtension},
    },
    rtp_transceiver::{
        SSRC,
        rtp_sender::{RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind},
    },
};
use tokio::{spawn, sync::broadcast, task::JoinHandle};
use tracing::{Instrument, debug_span, info, trace, warn};
use webrtc::{
    media_stream::track_local::{TrackLocal, static_rtp::TrackLocalStaticRTP},
    peer_connection::PeerConnection,
};

use crate::{
    api::stream::webrtc::{opus_codec, stream::media_queue_capacity},
    app::AppError,
    random_bytes,
};

// TODO: add audio over unreliable data channels using AudioStream and AudioPayloader

pub struct AudioChannel {
    frame_sender: broadcast::Sender<(Duration, Bytes)>,
    worker: JoinHandle<()>,
}

impl Drop for AudioChannel {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

impl AudioChannel {
    pub async fn new_track(
        stream: &MoonlightStream,
        peer: &dyn PeerConnection,
    ) -> Result<Self, AppError> {
        // TODO: what audio format is used?

        let config = stream.audio_setup();

        // Create audio track
        let mut ssrc = [0; 4];
        random_bytes(&mut ssrc)?;
        let ssrc = SSRC::from_ne_bytes(ssrc);

        let mut codec = opus_codec();
        codec.channels = config.channel_count as u16;

        let track = Arc::new(TrackLocalStaticRTP::new(MediaStreamTrack::new(
            "audio".to_string(),
            "audio".to_string(),
            "audio".to_string(),
            RtpCodecKind::Audio,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(ssrc),
                    ..Default::default()
                },
                codec: codec.clone(),
                ..Default::default()
            }],
        )));

        let sender = peer
            .add_track(Arc::clone(&track) as Arc<dyn TrackLocal>)
            .await?;

        info!(audio_config = ?config, codec = ?codec, "finished audio track setup");

        let rate = config.sample_rate.div_ceil(config.samples_per_frame.max(1));
        let (frame_sender, mut frame_receiver) =
            broadcast::channel::<(Duration, Bytes)>(media_queue_capacity(rate));

        let worker = spawn(
            async move {
                let mut sequence_number = 0u16;
                let mut negotiated_payload_type: Option<u8> = None;

                loop {
                    let (frame_time, payload) = match frame_receiver.recv().await {
                        Ok(frame) => frame,
                        // Opus can continue at the next timestamp after an overrun.
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    };
                    let payload_type = match negotiated_payload_type {
                        Some(pt) => pt,
                        None => {
                            match sender.get_parameters().await {
                                Ok(parameters) => {
                                    match parameters
                                    .rtp_parameters
                                    .codecs
                                    .iter()
                                    .find(|codec| {
                                        codec.rtp_codec.mime_type
                                        .eq_ignore_ascii_case("audio/opus")
                                    })
                                    {
                                        Some(codec) => {
                                            let pt = codec.payload_type;
                                            negotiated_payload_type = Some(pt);

                                            info!(
                                                payload_type = pt,
                                                "using negotiated Opus payload type"
                                            );

                                            pt
                                        }
                                        None => {
                                            warn!("Opus codec not negotiated yet; dropping audio frame");
                                            continue;
                                        }
                                    }
                                }
                                Err(error) => {
                                    warn!(error = %error, "failed to get negotiated audio parameters");
                                    continue;
                                }
                            }
                        }
                    };
                    let timestamp = (frame_time.as_millis() * 48) as u32;
                    trace!(len = ?payload.len(), timestamp = ?frame_time, payload_type, "audio frame");
                    sequence_number = sequence_number.wrapping_add(1);
                    // Opus doesn't need any special payloading: https://github.com/webrtc-rs/webrtc/blob/6b94718e23111df28125f96af4b0de8cbb3dfd0d/rtp/src/codecs/opus/mod.rs#L9-L24
                    if let Err(err) = track
                        .write_rtp_with_extensions(
                            Packet {
                                header: Header {
                                    version: 2,
                                    sequence_number,
                                    timestamp,
                                    payload_type,
                                    ssrc,
                                    ..Default::default()
                                },
                                payload,
                            },
                            &[HeaderExtension::PlayoutDelay(PlayoutDelayExtension {
                                min_delay: 0,
                                max_delay: 0,
                            })],
                        )
                        .await
                    {
                        warn!(error = %err, "failed to send audio frame");
                    }
                }
            }
            .instrument(debug_span!("audio frame relay")),
        );

        Ok(Self {
            frame_sender,
            worker,
        })
    }

    pub fn on_frame(&mut self, frame: AudioFrame<Bytes>) {
        let _ = self.frame_sender.send((frame.timestamp, frame.buffer));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn slow_writer_keeps_recent_opus_timestamps_and_stops_on_drop() {
        let (frame_sender, mut receiver) = broadcast::channel(media_queue_capacity(200));
        let (guard, stopped) = tokio::sync::oneshot::channel::<()>();
        let mut audio = AudioChannel {
            frame_sender,
            worker: spawn(async move {
                let _guard = guard;
                std::future::pending().await
            }),
        };
        for index in 0..200 {
            audio.on_frame(AudioFrame {
                timestamp: Duration::from_millis(index * 5),
                buffer: Bytes::from_static(&[1]),
            });
        }
        assert!(matches!(
            receiver.recv().await,
            Err(broadcast::error::RecvError::Lagged(184))
        ));
        let (timestamp, _) = receiver.recv().await.expect("recent audio");
        assert_eq!(timestamp, Duration::from_millis(920));
        drop(audio);
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), stopped).await,
            Ok(Err(_))
        ));
    }
}
