use std::{collections::HashMap, mem::swap, sync::Arc, time::Duration};

use bytes::{Bytes, BytesMut};
use moonlight_common::{
    types::video::{
        FrameType, SunshineHdrMetadata, VideoFormat, VideoFormats, VideoSetup, frame::VideoFrame,
    },
    webrtc::sdp::Session,
};
use rtc::{
    media_stream::MediaStreamTrack,
    peer_connection::configuration::media_engine::{MIME_TYPE_AV1, MIME_TYPE_H264, MIME_TYPE_HEVC},
    rtp::{
        Header, Packet,
        codec::{av1::Av1Payloader, h264::H264Payloader, h265::RTP_OUTBOUND_MTU},
        extension::{HeaderExtension, playout_delay_extension::PlayoutDelayExtension},
        packetizer::Payloader,
    },
    rtp_transceiver::{
        SSRC,
        rtp_sender::{
            RTCPFeedback, RTCRtpCodec, RTCRtpCodecParameters, RTCRtpCodingParameters,
            RTCRtpEncodingParameters, RTCRtpFecParameters, RtpCodecKind,
        },
    },
};
use tokio::{
    sync::{broadcast, mpsc},
    task::JoinSet,
    time::Instant,
};
use tracing::{Instrument, debug, debug_span, info, warn};
use webrtc::{
    media_stream::track_local::{TrackLocal, TrackLocalEvent, static_rtp::TrackLocalStaticRTP},
    peer_connection::PeerConnection,
};

use crate::{
    api::stream::webrtc::{
        ext_color_space::ColorSpaceExtension, forward_interceptor::is_keyframe_request,
        stream::media_queue_capacity, video::h265::H265Payloader,
    },
    app::AppError,
    random_bytes,
};

mod h265;
#[cfg(test)]
mod tests;

pub enum VideoChannelEvent {
    SignalIdr,
}

// Snapshot metadata with its frame so an eviction cannot lose an HDR change.
type QueuedFrame = (Arc<VideoFrame>, Option<SunshineHdrMetadata>);

struct FrameReader {
    queue: broadcast::Receiver<QueuedFrame>,
    requests: mpsc::Sender<VideoChannelEvent>,
    waiting_for_idr: bool,
    last_request: Option<Instant>,
}

impl FrameReader {
    fn recover(&mut self) {
        self.waiting_for_idr = true;
        // Match Moonlight's IDR retry interval. Don't turn sustained pressure
        // into an expensive keyframe request on every discarded P-frame.
        let now = Instant::now();
        if self
            .last_request
            .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(1))
        {
            let _ = self.requests.try_send(VideoChannelEvent::SignalIdr);
            self.last_request = Some(now);
        }
    }

    async fn next(&mut self) -> Option<QueuedFrame> {
        loop {
            match self.queue.recv().await {
                Err(broadcast::error::RecvError::Closed) => return None,
                Err(broadcast::error::RecvError::Lagged(_)) => self.waiting_for_idr = true,
                Ok(frame) => {
                    // Never send a delta frame that depends on an evicted frame.
                    // H.264/HEVC use the parsed bitstream type, AV1 the host type.
                    if self.waiting_for_idr && frame.0.parsed_frame_type != FrameType::Idr {
                        self.recover();
                        continue;
                    }
                    self.waiting_for_idr = false;
                    return Some(frame);
                }
            }
        }
    }
}

enum State {
    SelectVideoFormat,
    Panic,
    Sending {
        frame_sender: broadcast::Sender<QueuedFrame>,
        hdr_metadata: Option<SunshineHdrMetadata>,
        event_receiver: mpsc::Receiver<VideoChannelEvent>,
        // Dropping the channel aborts both tasks, including a blocked writer.
        _workers: JoinSet<()>,
    },
}

pub struct VideoChannel {
    video_formats: HashMap<VideoFormat, RTCRtpCodecParameters>,
    state: State,
}

impl VideoChannel {
    pub fn new(sdp: &Session, preferred_formats: VideoFormats) -> Result<Self, AppError> {
        let mut video_formats_mapping = get_video_formats(sdp);

        // Remove all not preferred codecs
        for format in VideoFormat::all() {
            if !format.contained_in(preferred_formats) {
                video_formats_mapping.remove(&format);
            }
        }

        debug!(count = video_formats_mapping.len(), "found video codecs");

        Ok(Self {
            video_formats: video_formats_mapping,
            state: State::SelectVideoFormat,
        })
    }

    pub fn supported_video_formats(&self) -> &HashMap<VideoFormat, RTCRtpCodecParameters> {
        &self.video_formats
    }

    pub async fn on_video_format_selected(
        &mut self,
        setup: VideoSetup,
        peer: &dyn PeerConnection,
    ) -> Result<(), AppError> {
        let mut new_state = State::Panic;
        swap(&mut new_state, &mut self.state);

        // Check video format
        let format = setup.format;
        let Some(codec) = self.video_formats.remove(&format) else {
            return Err(AppError::WebRtcClientCodecNotSupported);
        };

        // Create video track
        let mut ssrc = [0; 4];
        random_bytes(&mut ssrc)?;
        let ssrc = SSRC::from_ne_bytes(ssrc);

        let mut fec_ssrc = [0; 4];
        random_bytes(&mut fec_ssrc)?;
        let fec_ssrc = SSRC::from_ne_bytes(fec_ssrc);

        let payload_type = codec.payload_type;
        let clock_rate = codec.rtp_codec.clock_rate;

        let track = Arc::new(TrackLocalStaticRTP::new(MediaStreamTrack::new(
            "video".to_string(),
            "moonlight".to_string(),
            "video".to_string(),
            RtpCodecKind::Video,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(ssrc),
                    fec: Some(RTCRtpFecParameters { ssrc: fec_ssrc }),
                    ..Default::default()
                },
                codec: codec.rtp_codec.clone(),
                ..Default::default()
            }],
        )));

        peer.add_track(Arc::clone(&track) as Arc<dyn TrackLocal>)
            .await?;

        let mut payloader = if format.contained_in(VideoFormats::MASK_H264) {
            Box::new(H264Payloader::default()) as Box<dyn Payloader + Send + Sync>
        } else if format.contained_in(VideoFormats::MASK_H265) {
            Box::new(H265Payloader::default()) as Box<dyn Payloader + Send + Sync>
        } else {
            Box::new(Av1Payloader::default()) as Box<dyn Payloader + Send + Sync>
        };

        debug!(codec = ?format, payload_type, "webrtc video channel codec selected");

        let (frame_sender, queue) = broadcast::channel(media_queue_capacity(setup.redraw_rate));
        // Multiple feedback packets can wait on the same keyframe.
        let (event_sender, event_receiver) = mpsc::channel(1);
        let mut workers = JoinSet::new();

        workers.spawn({
            let track = track.clone();
            let event_sender = event_sender.clone();
            async move {
                while let Some(event) = track.poll().await {
                    if let TrackLocalEvent::OnRtcpPacket(packets) = event
                        && packets.iter().any(is_keyframe_request)
                    {
                        let _ = event_sender.try_send(VideoChannelEvent::SignalIdr);
                    }
                }
            }
            .instrument(debug_span!("video track event poller"))
        });

        workers.spawn(
            async move {
                let mut sequence_number = 0u16;
                let mut frames = FrameReader {
                    queue,
                    requests: event_sender,
                    waiting_for_idr: false,
                    last_request: None,
                };

                while let Some((frame, hdr_metadata)) = frames.next().await {
                    let timestamp =
                        (frame.metadata.timestamp.as_millis() * clock_rate as u128 / 1000) as u32;
                    let Ok(payloads) = packetize(&frame, format, &mut *payloader) else {
                        frames.recover();
                        continue;
                    };
                    drop(frame);

                    let len = payloads.len();
                    for (i, payload) in payloads.into_iter().enumerate() {
                        sequence_number = sequence_number.wrapping_add(1);

                        let is_last = i == len - 1;

                        let extensions: &[HeaderExtension] =
                            if is_last && let Some(_metadata) = &hdr_metadata {
                                // TODO: find correct hdr fields
                                let _color_space = ColorSpaceExtension::default();

                                &[
                                    HeaderExtension::PlayoutDelay(PlayoutDelayExtension {
                                        min_delay: 0,
                                        max_delay: 0,
                                    }),
                                    // HeaderExtension::Custom {
                                    //     uri: Cow::Borrowed(COLOR_SPACE_URI),
                                    //     extension: Box::new(ColorSpaceExtension {}),
                                    // },
                                ]
                            } else {
                                &[HeaderExtension::PlayoutDelay(PlayoutDelayExtension {
                                    min_delay: 0,
                                    max_delay: 0,
                                })]
                            };

                        if let Err(err) = track
                            .write_rtp_with_extensions(
                                Packet {
                                    header: Header {
                                        version: 2,
                                        // Marker needs to mark the end of one frame
                                        marker: is_last,
                                        sequence_number,
                                        timestamp,
                                        payload_type,
                                        ssrc,
                                        ..Default::default()
                                    },
                                    payload,
                                },
                                extensions,
                            )
                            .await
                        {
                            warn!(error = %err, "failed to send video packet");
                            frames.recover();
                            break;
                        }
                    }
                }
            }
            .instrument(debug_span!("video frame relay")),
        );

        self.state = State::Sending {
            frame_sender,
            hdr_metadata: None,
            event_receiver,
            _workers: workers,
        };

        info!(codec = ?format, "finished video track setup");

        Ok(())
    }

    pub fn on_frame(&mut self, frame: VideoFrame) {
        match &mut self.state {
            State::SelectVideoFormat | State::Panic => {
                panic!("VideoChannel is in an invalid state")
            }
            State::Sending {
                frame_sender,
                hdr_metadata,
                ..
            } => {
                let _ = frame_sender.send((Arc::new(frame), *hdr_metadata));
            }
        }
    }

    pub fn set_hdr_enabled(&mut self, _enabled: bool, metadata: Option<SunshineHdrMetadata>) {
        let State::Sending { hdr_metadata, .. } = &mut self.state else {
            panic!("VideoChannel is in an invalid state");
        };
        *hdr_metadata = metadata;
    }

    pub async fn drive(&mut self) -> Result<VideoChannelEvent, AppError> {
        let State::Sending { event_receiver, .. } = &mut self.state else {
            panic!("VideoChannel is in an invalid state");
        };
        event_receiver.recv().await.ok_or(AppError::StreamClosed)
    }
}

fn packetize(
    frame: &VideoFrame,
    format: VideoFormat,
    payloader: &mut dyn Payloader,
) -> Result<Vec<Bytes>, webrtc::error::Error> {
    if format.contained_in(VideoFormats::MASK_H264 | VideoFormats::MASK_H265) {
        let mut payloads = Vec::new();
        for buffer in &frame.buffers {
            // Each buffer already owns a complete Annex B NAL. Share its bytes
            // with the codec instead of copying every frame before fragmentation.
            let offset = if buffer.data.starts_with(&[0, 0, 1]) {
                3
            } else if buffer.data.starts_with(&[0, 0, 0, 1]) {
                4
            } else {
                warn!(len = buffer.data.len(), "missing annex b start code");
                0
            };
            let data = buffer.data.slice(offset..);
            let parts = payloader.payload(RTP_OUTBOUND_MTU - 12, &data)?;
            if payloads.is_empty() {
                // Most frames have one picture NAL. Reuse its packet vector.
                payloads = parts;
            } else {
                payloads.extend(parts);
            }
        }
        Ok(payloads)
    } else if frame.buffers.len() == 1 {
        payloader.payload(RTP_OUTBOUND_MTU, &frame.buffers[0].data)
    } else {
        // AV1 needs one contiguous bitstream.
        let len = frame.buffers.iter().map(|b| b.data.len()).sum();
        let mut full_frame = BytesMut::with_capacity(len);
        for buffer in &frame.buffers {
            full_frame.extend_from_slice(&buffer.data);
        }
        payloader.payload(RTP_OUTBOUND_MTU, &full_frame.freeze())
    }
}

fn get_video_formats(sdp: &Session) -> HashMap<VideoFormat, RTCRtpCodecParameters> {
    let mut formats = HashMap::default();

    // -- Find and extract codec and sdp fmtp line
    let mut codec_and_clock_rate = HashMap::<_, (&str, _)>::default();
    let mut sdp_fmtp_lines = HashMap::<_, &str>::default();

    for media in &sdp.medias {
        for attribute in &media.attributes {
            let Some(value) = &attribute.value else {
                continue;
            };

            match attribute.attribute.as_str() {
                "rtpmap" => {
                    let Some((pt, codec, clock_rate)) = parse_rtpmap(value) else {
                        warn!("failed to parse rtpmap");
                        continue;
                    };

                    codec_and_clock_rate.insert(pt, (codec, clock_rate));
                }
                "fmtp" => {
                    let Some((pt, sdp_fmtp_line)) = parse_fmtp(value) else {
                        warn!("failed to parse fmtp");
                        continue;
                    };

                    sdp_fmtp_lines.insert(pt, sdp_fmtp_line);
                }
                _ => {}
            }
        }
    }

    // -- Add all recognized codecs
    for (pt, (codec, clock_rate)) in &codec_and_clock_rate {
        let sdp_fmtp_line = sdp_fmtp_lines.get(pt).unwrap_or(&"");

        if codec.eq_ignore_ascii_case("H264") {
            if !sdp_fmtp_line.contains("packetization-mode=1") {
                // Single NAL mode is not supported
                continue;
            }

            // Get profile
            let mut format = VideoFormat::H264;

            let attributes = sdp_fmtp_line.split(";");
            for (attribute, value) in attributes.filter_map(|attribute| attribute.split_once("=")) {
                if attribute == "profile-level-id" {
                    if value.starts_with("64") {
                        format = VideoFormat::H264;
                    } else if value.starts_with("f4") {
                        format = VideoFormat::H264High8_444;
                    } else {
                        debug!("found unknown h264 profile-level-id");
                    }
                }
            }

            formats.insert(
                format,
                RTCRtpCodecParameters {
                    rtp_codec: RTCRtpCodec {
                        mime_type: MIME_TYPE_H264.to_string(),
                        sdp_fmtp_line: sdp_fmtp_line.to_string(),
                        clock_rate: *clock_rate,
                        rtcp_feedback: video_rtcp_feedback(),
                        ..Default::default()
                    },
                    payload_type: *pt,
                },
            );
        } else if codec.eq_ignore_ascii_case("H265") {
            // Get profile
            let mut format = VideoFormat::H265;

            let attributes = sdp_fmtp_line.split(";");
            for (attribute, value) in attributes.filter_map(|attribute| attribute.split_once("=")) {
                if attribute == "profile-id" {
                    match value {
                        "1" => format = VideoFormat::H265,
                        "2" => format = VideoFormat::H265Main10,
                        _ => debug!("unknown h265 profile-id"),
                    }
                }
            }

            formats.insert(
                format,
                RTCRtpCodecParameters {
                    rtp_codec: RTCRtpCodec {
                        mime_type: MIME_TYPE_HEVC.to_string(),
                        sdp_fmtp_line: sdp_fmtp_line.to_string(),
                        clock_rate: *clock_rate,
                        rtcp_feedback: video_rtcp_feedback(),
                        ..Default::default()
                    },
                    payload_type: *pt,
                },
            );
        } else if codec.eq_ignore_ascii_case("AV1") {
            // Get profile
            let mut format = VideoFormat::Av1Main8;

            let attributes = sdp_fmtp_line.split(";");
            for (attribute, value) in attributes.filter_map(|attribute| attribute.split_once("=")) {
                if attribute == "profile" {
                    match value {
                        "1" => format = VideoFormat::Av1Main8,
                        "2" => format = VideoFormat::Av1High8_444,
                        "4" => {
                            // TODO: range extensions
                        }
                        // TODO: how do the Main10 / High10 profiles work?
                        _ => debug!("unknown av1 profile"),
                    }
                }
            }

            formats.insert(
                format,
                RTCRtpCodecParameters {
                    rtp_codec: RTCRtpCodec {
                        mime_type: MIME_TYPE_AV1.to_string(),
                        sdp_fmtp_line: sdp_fmtp_line.to_string(),
                        clock_rate: *clock_rate,
                        rtcp_feedback: video_rtcp_feedback(),
                        ..Default::default()
                    },
                    payload_type: *pt,
                },
            );
        }
    }

    formats
}
fn parse_rtpmap(attribute_value: &str) -> Option<(u8, &str, u32)> {
    let (pt_str, full_codec) = attribute_value.split_once(' ')?;
    let pt = pt_str.parse::<u8>().ok()?;

    // identify codec
    let (codec_str, clock_rate_str) = full_codec.split_once('/')?;

    let clock_rate = clock_rate_str.parse::<u32>().ok()?;

    Some((pt, codec_str, clock_rate))
}
fn parse_fmtp(attribute_value: &str) -> Option<(u8, &str)> {
    let (pt_str, sdp_fmtp_line) = attribute_value.split_once(' ')?;
    let pt = pt_str.parse::<u8>().ok()?;

    Some((pt, sdp_fmtp_line))
}

pub(super) fn video_rtcp_feedback() -> Vec<RTCPFeedback> {
    vec![
        RTCPFeedback {
            // negative acknowledgement
            typ: "nack".to_string(),
            parameter: "".to_string(),
        },
        RTCPFeedback {
            // picture loss indicator (idr)
            typ: "nack".to_string(),
            parameter: "pli".to_string(),
        },
        RTCPFeedback {
            // receiver estimated maximum bitrate
            typ: "goog-remb".to_string(),
            parameter: "".to_string(),
        },
    ]
}
