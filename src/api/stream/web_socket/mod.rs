use std::{pin::pin, time::Duration};

use crate::api::{
    bindings::{
        HostError, PairStatus, StreamStatsClientboundMessage, StreamStatsServerboundMessage,
        WebSocketChannel, WebSocketClientboundMessage, WebSocketServerboundMessage,
        WebSocketStreamResponse,
    },
    stream::{
        PACKET_SIZE, apply_role_restrictions,
        session::StreamSession,
        web_socket::delay_controller::{DelayController, DelayState},
    },
};
use actix_web::{
    Error, HttpRequest, HttpResponse, get,
    rt::spawn,
    web::{Data, Payload},
};
use actix_ws::{CloseCode, Message, MessageStream};
use bytes::Bytes;
use moonlight_common::{
    proto::stream::{
        audio::stream::AudioStreamEvent, control::stream::ControlStreamEvent,
        video::stream::VideoStreamEvent,
    },
    tokio::{MoonlightStream, MoonlightStreamEvent},
    types::{
        app::AppId,
        audio::AudioConfig,
        connection::{EncryptionFlags, MoonlightStreamSettings, StreamingConfig},
        control::{
            ActiveGamepads, EstimatedRttInfo,
            packet::{ControlPacket, ControlPacketConfig, PacketDirection},
        },
        error::Error as MoonlightError,
        video::{
            ColorRange, ColorSpace, ServerFrameType, VideoCapabilities, VideoFormats,
            VideoFrameBuffer,
        },
    },
};
use tokio::{
    select,
    sync::mpsc::{Permit, Receiver, Sender, channel, error::TrySendError},
    time::{Instant, MissedTickBehavior, interval, sleep, timeout},
};
use tracing::{Instrument, debug, debug_span, error, info, instrument, trace, warn};

use crate::{
    api::stream::create_control_packet_config,
    app::{App, AppError, auth::UserAuth, host::HostId, user::AuthenticatedUser},
};

/// Queue delay below which the client has caught up and video is sent again.
const RESUME_DELAY: Duration = Duration::from_millis(50);
/// Minimum time between idr requests while video is dropped.
const IDR_REQUEST_INTERVAL: Duration = Duration::from_millis(250);
/// If the delay is still high after dropping video for this long, nothing is queued anymore
/// and the latency of the link itself has changed.
// ponytail: fixed timeout, a slow link with a large send buffer can take longer to drain
const REBASE_AFTER: Duration = Duration::from_millis(500);
/// After resuming, the idr itself briefly raises the delay, so only severe delay drops video again.
const RESUME_GRACE: Duration = Duration::from_millis(300);
/// Leave room for the delay controller to shed video and audio first. Even a
/// stalled socket may keep accumulating control messages, pings and replies.
const MAX_PENDING_MESSAGES: usize = 512;

mod delay_controller;

enum WsData {
    Ping(Bytes),
    Bytes(Bytes),
    Text(String),
}

async fn write_ws(mut socket: actix_ws::Session, mut receiver: Receiver<WsData>) {
    while let Some(data) = receiver.recv().await {
        let result = match data {
            WsData::Bytes(bytes) => socket.binary(bytes).await,
            WsData::Text(text) => socket.text(text).await,
            WsData::Ping(bytes) => socket.ping(&bytes).await,
        };
        if result.is_err() {
            break;
        }
    }
    debug!("stopped web socket sending task");
}

#[get("/host/stream/web_socket")]
#[instrument(skip_all)]
pub async fn web_socket_stream(
    app: Data<App>,
    mut user: AuthenticatedUser,
    auth: UserAuth,
    req: HttpRequest,
    body_stream: Payload,
) -> Result<HttpResponse, Error> {
    if !user
        .role()
        .await?
        .permissions()
        .await?
        .allow_transport_websockets
    {
        return Err(AppError::Forbidden.into());
    }

    // upgrade connection to web socket connection
    let (res, ws_sender, ws_receiver) = actix_ws::handle(&req, body_stream)?;
    let session = StreamSession::new(app, auth, user.id());
    let socket = ws_sender.clone();

    // Create custom send task
    let (ws_channel_sender, ws_channel_receiver) = channel(MAX_PENDING_MESSAGES);
    let mut writer =
        spawn(write_ws(ws_sender, ws_channel_receiver).instrument(debug_span!("ws_sender")));

    spawn(
        async move {
            let close_on_revoke = async {
                // Discard any pending media, even if the writer is backpressured.
                writer.abort();
                let _ = timeout(
                    Duration::from_secs(1),
                    socket.close(Some(CloseCode::Policy.into())),
                )
                .await;
            };
            match handle_ws(
                user,
                &ws_channel_sender,
                ws_receiver,
                session,
                close_on_revoke,
            )
            .await
            {
                Ok(_) => {}
                Err(AppError::StreamClosed) => writer.abort(),
                Err(AppError::Moonlight(MoonlightError::StatusCode { code, reason })) => {
                    error!(code, "host rejected web socket stream");
                    if send_ws_message(
                        &ws_channel_sender,
                        WebSocketClientboundMessage::HostError(HostError {
                            code,
                            reason: (!reason.is_empty()).then_some(reason),
                        }),
                    )
                    .is_err()
                    {
                        debug!("failed to send error back to client");
                    }
                }
                Err(_) => error!("web socket stream failed"),
            }
            // Allow a final host response to drain, but never leave a blocked
            // writer holding media after the relay task has finished.
            drop(ws_channel_sender);
            if timeout(Duration::from_secs(1), &mut writer).await.is_err() {
                writer.abort();
            }
        }
        .instrument(debug_span!("ws handler")),
    );

    Ok(res)
}

async fn handle_ws(
    mut user: AuthenticatedUser,
    ws_sender: &Sender<WsData>,
    mut ws_receiver: MessageStream,
    session: StreamSession,
    close_on_revoke: impl Future<Output = ()>,
) -> Result<(), AppError> {
    let control_config = create_control_packet_config();

    // See if the user is allowed to use web sockets
    let permissions = user.role().await?.permissions().await?;
    if !permissions.allow_transport_websockets {
        return Err(AppError::Forbidden);
    }

    // Wait for stream request
    let stream_request = select! {
        _ = sleep(Duration::from_secs(10)) => {
            return Err(AppError::StreamClosed);
        }
        request = ws_receiver.recv() => request
    };

    // Deserialize message
    let stream_request = match stream_request.ok_or(AppError::StreamClosed)? {
        Ok(Message::Text(text)) => text,
        Ok(_) => {
            error!("web socket received unexpected start message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(error = %err, "web socket protocol error");
            return Err(AppError::StreamClosed);
        }
    };
    let stream_request = match serde_json::from_str::<WebSocketServerboundMessage>(&stream_request)
    {
        Ok(WebSocketServerboundMessage::Request(request)) => request,
        Ok(_) => {
            error!("expected web socket stream request but got another message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(
                line = err.line(),
                column = err.column(),
                "failed to deserialize stream request"
            );
            return Err(AppError::StreamClosed);
        }
    };

    // -- Get host
    let host_id = HostId(stream_request.host_id);
    let mut host = user.host(host_id).await?;

    let mut client = host.use_moonlight_client(&mut user).await?;

    let pair_status = host.is_paired(&mut user).await?;
    if !matches!(pair_status, PairStatus::Paired) {
        return Err(AppError::HostNotPaired);
    }

    // -- Get Apps
    let app_id = AppId(stream_request.app_id);
    let apps = client.app_list().await?;
    let app_title = apps
        .into_iter()
        .find(|app| app.id == app_id)
        .map(|app| app.title);

    // -- Start stream
    // get settings
    let mut settings = MoonlightStreamSettings {
        width: stream_request.width,
        height: stream_request.height,
        fps: stream_request.fps,
        fps_x100: stream_request.fps * 100,
        bitrate: stream_request.bitrate,
        packet_size: PACKET_SIZE,
        // A dedicated relay may reach Sunshine across a separate network.
        encryption_flags: EncryptionFlags::VIDEO
            | EncryptionFlags::AUDIO
            | EncryptionFlags::FOUNDATION_MICROPHONE,
        streaming_remotely: StreamingConfig::Auto,
        sops: true,
        hdr: stream_request.hdr,
        supported_video_formats: resolve_supported_video_formats(
            stream_request.supported_codecs,
            stream_request.preferred_codecs,
        ),
        // TODO: color range?
        color_space: ColorSpace::Rec709,
        color_range: ColorRange::Limited,
        local_audio_play_mode: stream_request.local_audio_play_mode,
        audio_config: AudioConfig::STEREO,
        gamepads_attached: ActiveGamepads::empty(),
        gamepads_persist_after_disconnect: false,
        // TODO: mic?
        enable_mic: false,
    };

    // apply permissions
    apply_role_restrictions(&permissions, &mut settings);

    if settings.supported_video_formats.is_empty() {
        error!(
            supported_codecs = stream_request.supported_codecs,
            preferred_codecs = stream_request.preferred_codecs,
            "failed to start stream because no compatible video codec is available"
        );
        return Err(AppError::WebRtcClientCodecNotSupported);
    }

    // adjust settings
    let info = client.server_info().await?;

    settings.adjust_for_server(
        info.app_version,
        &info.gfe_version,
        info.server_codec_mode_support,
    )?;

    info!(
        width = settings.width,
        height = settings.height,
        fps = settings.fps,
        "starting stream"
    );

    // start stream
    if !session.valid().await {
        close_on_revoke.await;
        return Ok(());
    }
    let mut stream = client
        .start_stream(settings, VideoCapabilities::default(), app_id)
        .await?;

    info!("connected to host");

    // send stream start response
    let audio_setup = stream.audio_setup();
    let video_setup = stream.video_setup();

    let response = WebSocketClientboundMessage::Response(WebSocketStreamResponse {
        video_codec: video_setup.format as u32,
        audio_sample_rate: audio_setup.sample_rate,
        audio_channel_count: audio_setup.channel_count,
        audio_streams: audio_setup.streams,
        audio_coupled_streams: audio_setup.coupled_streams,
        audio_samples_per_frame: audio_setup.samples_per_frame,
        audio_mapping: audio_setup.mapping,
        app_name: app_title,
    });
    info!("sending response to client");

    let result = select! {
        biased;
        _ = session.revoked() => {
            tokio::join!(biased; close_on_revoke, disconnect_host(&mut stream));
            return Ok(());
        }
        // A failed writer drops the receiver. Stop even if no media is arriving.
        _ = ws_sender.closed() => Err(AppError::StreamClosed),
        result = async {
            send_ws_message(ws_sender, response)?;
            ws_loop(ws_sender, ws_receiver, &mut stream, control_config).await
        } => result,
    };
    disconnect_host(&mut stream).await;
    result
}

async fn disconnect_host(stream: &mut MoonlightStream) {
    if !stream.is_alive() {
        return;
    }
    let _ = stream.disconnect();
    // Drive only the host's shutdown. Forward no more input or media.
    let drain = async { while stream.is_alive() && stream.drive().await.is_ok() {} };
    let _ = timeout(Duration::from_secs(2), drain).await;
}

async fn ws_loop(
    ws_sender: &Sender<WsData>,
    mut ws_receiver: MessageStream,
    stream: &mut MoonlightStream,
    control_config: ControlPacketConfig,
) -> Result<(), AppError> {
    let mut relay_stats_ticker = pin!(interval(Duration::from_secs(1)));
    let mut ping_ticker = pin!(interval(Duration::from_millis(100)));
    relay_stats_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    ping_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut delay_controller = DelayController::default();

    let mut dropping_video_since: Option<Instant> = None;
    let mut last_idr_request = Instant::now();
    let mut resumed_at = Instant::now();

    loop {
        if !stream.is_alive() {
            break;
        }

        delay_controller.update(Instant::now());

        select! {
            // drive the moonlight stream forward
            result = stream.drive() => {
                let event = result?;

                match event {
                    MoonlightStreamEvent::Audio(AudioStreamEvent::OnFrame(frame)) => {
                        if matches!(delay_controller.delay_state(Instant::now()), DelayState::Severe) {
                            trace!("dropping audio packet because of congestion");
                            continue;
                        }

                        reserve(ws_sender)?.send(binary_packet(WebSocketChannel::AUDIO, &frame.buffer));
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::SignalIdr) => {
                        if let Err(err) = stream.send_raw(ControlPacket::RequestIdr) {
                            warn!(error = %err, "failed to request idr after the moonlight video stream requested an idr");
                        }
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::OnFrame(frame)) => {
                        let is_idr = frame.metadata.frame_type == ServerFrameType::Idr;

                        let now = Instant::now();

                        if let Some(since) = dropping_video_since {
                            // A stalled client is behind, not on a slower link, so only answered pings may move the base.
                            if now.duration_since(since) >= REBASE_AFTER
                                && delay_controller.queue_delay(now) > RESUME_DELAY
                                && !delay_controller.is_stalled(now)
                            {
                                debug!(queue_delay = ?delay_controller.queue_delay(now), "delay stays high without video, taking it as the new base latency");
                                delay_controller.rebase();
                            }

                            let caught_up = delay_controller.queue_delay(now) <= RESUME_DELAY;

                            if is_idr && caught_up {
                                info!(dropped_for = ?now.duration_since(since), "web socket client caught up, resuming video");

                                dropping_video_since = None;
                                resumed_at = now;
                            } else {
                                // Only request an idr once the queue has drained, an earlier one would be dropped too.
                                if caught_up && now.duration_since(last_idr_request) >= IDR_REQUEST_INTERVAL {
                                    last_idr_request = now;

                                    if let Err(err) = stream.send_raw(ControlPacket::RequestIdr) {
                                        warn!(error = %err, "failed to request idr");
                                    }
                                }
                                continue;
                            }
                        } else if match delay_controller.delay_state(now) {
                            DelayState::Normal => false,
                            DelayState::Congested => now.duration_since(resumed_at) >= RESUME_GRACE,
                            DelayState::Severe => true,
                        } {
                            warn!(queue_delay = ?delay_controller.queue_delay(now), "web socket client is behind, dropping video until it caught up");

                            dropping_video_since = Some(now);
                            continue;
                        }

                        reserve(ws_sender)?.send(video_packet(is_idr, frame.metadata.timestamp, &frame.buffers));
                    }
                    MoonlightStreamEvent::Control(ControlStreamEvent::Packet(packet)) => {
                        let mut buffer = [0; ControlPacket::MAX_SIZE];
                        let Ok(len) = packet.serialize(&control_config, &mut buffer) else {
                            debug!("skipping unsupported control packet");
                            continue;
                        };
                        reserve(ws_sender)?.send(binary_packet(WebSocketChannel::CONTROL, &buffer[..len]));
                    }
                    _ => {}
                }
            }
            // delay controller
            _ = ping_ticker.tick() => {
                let bytes = delay_controller.on_ping_send(Instant::now());

                reserve(ws_sender)?.send(WsData::Ping(bytes));
            }
            // relay stats
            _ = relay_stats_ticker.tick() => {
                send_relay_rtt(ws_sender, stream.estimated_rtt())?;
            }
            // Handle incoming ws requests
            result = ws_receiver.recv() => {
                let Some(Ok(message)) = result else {
                    return Err(AppError::StreamClosed);
                };

                match message {
                    Message::Binary(message) => {
                        if message.is_empty() {
                            continue;
                        }

                        if message[0] == WebSocketChannel::CONTROL {
                            let Some(packet) = ControlPacket::deserialize(
                                PacketDirection::ServerBound,
                                &control_config,
                                &message[1..],
                            ) else {
                                warn!("received unknown control packet");
                                continue;
                            };

                            if let Err(err) = stream.send_raw(packet) {
                                warn!(error = %err, "failed to send control packet");
                            }
                        }
                    }
                    Message::Text(text) => {
                        let message = match serde_json::from_str::<WebSocketServerboundMessage>(&text) {
                            Ok(value) => value,
                            Err(err) => {
                                warn!(line = err.line(), column = err.column(), "failed to deserialize serverbound web socket message");
                                continue;
                            }
                        };

                        if let WebSocketServerboundMessage::Stats(StreamStatsServerboundMessage::Ping(id)) =
                            message
                        {
                            send_ws_message(ws_sender, WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::Pong(id)))?;
                        }
                    }
                    Message::Pong(bytes) => {
                        delay_controller.on_pong_receive(&bytes, Instant::now());
                    }
                    Message::Close(_) => {
                        info!("client closed the web socket, stopping the host stream");
                        return Err(AppError::StreamClosed);
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(())
}

// Never block the Moonlight driver on a slow socket. Reserve before copying
// frame payloads, and stop a saturated stream instead of losing control packets.
fn reserve(sender: &Sender<WsData>) -> Result<Permit<'_, WsData>, AppError> {
    sender.try_reserve().map_err(|err| {
        if matches!(err, TrySendError::Full(_)) {
            warn!("web socket writer queue is full, stopping stream");
        }
        AppError::StreamClosed
    })
}

fn binary_packet(channel: u8, payload: &[u8]) -> WsData {
    let mut packet = Vec::with_capacity(1 + payload.len());
    packet.push(channel);
    packet.extend_from_slice(payload);
    WsData::Bytes(packet.into())
}

fn video_packet(is_idr: bool, timestamp: Duration, buffers: &[VideoFrameBuffer<Bytes>]) -> WsData {
    let payload_len: usize = buffers.iter().map(|buffer| buffer.data.len()).sum();
    let mut packet = Vec::with_capacity(6 + payload_len);
    packet.push(WebSocketChannel::VIDEO);
    packet.push(u8::from(is_idr));
    packet.extend_from_slice(&(timestamp.as_micros() as u32).to_be_bytes());
    for buffer in buffers {
        packet.extend_from_slice(&buffer.data);
    }
    WsData::Bytes(packet.into())
}

fn send_relay_rtt(
    sender: &Sender<WsData>,
    sample: Result<EstimatedRttInfo, MoonlightError>,
) -> Result<(), AppError> {
    let Ok(rtt) = sample else {
        trace!("host RTT unavailable, skipping sample");
        return Ok(());
    };
    send_ws_message(
        sender,
        WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::RelayRtt {
            rtt_ms: rtt.rtt.as_millis() as u32,
            rtt_variance_ms: rtt.rtt_variance.as_millis() as u32,
        }),
    )
}

fn send_ws_message(
    sender: &Sender<WsData>,
    message: WebSocketClientboundMessage,
) -> Result<(), AppError> {
    let text = serde_json::to_string(&message).map_err(|err| {
        warn!(error = %err, "failed to encode web socket message");
        AppError::StreamClosed
    })?;
    reserve(sender)?.send(WsData::Text(text));
    Ok(())
}

fn resolve_supported_video_formats(supported_codecs: u32, preferred_codecs: u32) -> VideoFormats {
    let supported = VideoFormats::from_bits_retain(supported_codecs);
    let preferred = VideoFormats::from_bits_retain(preferred_codecs);

    if preferred.is_empty() {
        supported
    } else {
        supported & preferred
    }
}

#[cfg(test)]
mod tests {
    use actix_web::{FromRequest, test::TestRequest};
    use moonlight_common::types::video::BufferType;

    use super::*;

    #[test]
    fn missing_rtt_skips_only_one_sample() -> Result<(), AppError> {
        let (sender, mut receiver) = channel(1);
        send_relay_rtt(&sender, Err(MoonlightError::ConnectionTimeout))?;
        assert!(receiver.is_empty());
        send_relay_rtt(
            &sender,
            Ok(EstimatedRttInfo {
                rtt: Duration::from_millis(7),
                rtt_variance: Duration::from_millis(2),
            }),
        )?;
        let Ok(WsData::Text(text)) = receiver.try_recv() else {
            panic!("expected a relay RTT sample");
        };
        assert_eq!(
            text,
            r#"{"Stats":{"RelayRtt":{"rtt_ms":7,"rtt_variance_ms":2}}}"#
        );
        Ok(())
    }

    #[actix_web::test]
    async fn failed_socket_write_stops_writer_and_signals_producer() -> Result<(), Error> {
        let req = TestRequest::get()
            .insert_header(("Upgrade", "websocket"))
            .insert_header(("Connection", "upgrade"))
            .insert_header(("Sec-WebSocket-Version", "13"))
            .insert_header(("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="))
            .to_http_request();
        let (response, socket, _) = actix_ws::handle(&req, Payload::extract(&req).await?)?;
        drop(response); // Drop Actix's output without closing the relay queue.
        let (sender, receiver) = channel(1);
        reserve(&sender)?.send(WsData::Ping(Bytes::new()));
        timeout(Duration::from_secs(1), write_ws(socket, receiver))
            .await
            .expect("writer must exit with the sender still alive");
        assert!(sender.is_closed());
        assert!(matches!(reserve(&sender), Err(AppError::StreamClosed)));
        Ok(())
    }

    #[test]
    fn saturated_writer_stops_without_waiting_or_overwriting_packets() -> Result<(), AppError> {
        let (sender, mut receiver) = channel(1);
        reserve(&sender)?.send(binary_packet(WebSocketChannel::AUDIO, &[7, 8]));
        assert!(matches!(reserve(&sender), Err(AppError::StreamClosed)));
        let Ok(WsData::Bytes(bytes)) = receiver.try_recv() else {
            panic!("expected the queued audio frame");
        };
        assert_eq!(&bytes[..], &[WebSocketChannel::AUDIO, 7, 8]);
        Ok(())
    }

    #[test]
    fn video_retains_header_and_fragment_order() {
        let buffers = [
            VideoFrameBuffer {
                buffer_type: BufferType::Sps,
                data: Bytes::from_static(&[4, 5]),
            },
            VideoFrameBuffer {
                buffer_type: BufferType::PicData,
                data: Bytes::from_static(&[6]),
            },
        ];
        let timestamp = Duration::from_micros(0x0102_0304);
        let WsData::Bytes(bytes) = video_packet(true, timestamp, &buffers) else {
            panic!("expected video data");
        };
        assert_eq!(
            &bytes[..],
            &[WebSocketChannel::VIDEO, 1, 1, 2, 3, 4, 4, 5, 6]
        );
    }

    #[test]
    fn preferred_codecs_zero_uses_all_supported_codecs() {
        let supported = (VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, 0),
            VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8
        );
    }

    #[test]
    fn preferred_codecs_filters_supported_codecs() {
        let supported = 63233;
        let preferred = (VideoFormats::H264 | VideoFormats::H264_HIGH8_444).bits();

        let resolved = resolve_supported_video_formats(supported, preferred);
        assert_eq!(resolved, VideoFormats::H264);
        assert!(!resolved.contains(VideoFormats::AV1_MAIN8));
        assert!(!resolved.contains(VideoFormats::H265));
    }

    #[test]
    fn preferred_codecs_does_not_enable_unsupported_codecs() {
        let supported = VideoFormats::H264.bits();
        let preferred = (VideoFormats::H264 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, preferred),
            VideoFormats::H264
        );
    }

    #[test]
    fn preferred_codecs_disjoint_from_supported_returns_empty() {
        let supported = VideoFormats::H264.bits();
        let preferred = VideoFormats::AV1_MAIN8.bits();

        assert!(resolve_supported_video_formats(supported, preferred).is_empty());
    }
}
