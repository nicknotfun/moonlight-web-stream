use super::*;
use futures::FutureExt;
use moonlight_common::types::video::{
    ColorSpace, FrameIndex, ServerFrameType,
    frame::{VideoFrameMetadata, VideoFrameTimings},
};

fn frame(format: VideoFormat, data: Vec<u8>) -> VideoFrame {
    VideoFrame::parse_bytes(
        VideoFrameMetadata {
            frame_index: FrameIndex(1),
            // Deliberately claim IDR, even for P-frames. Trust the parsed NAL.
            frame_type: ServerFrameType::Idr,
            timestamp: Duration::ZERO,
            host_processing_latency: None,
            format,
            color_space: ColorSpace::Rec709,
        },
        VideoFrameTimings {
            receive_time: Duration::ZERO,
            enqueue_time: Duration::ZERO,
        },
        Bytes::from(data),
    )
    .expect("synthetic frame")
}

#[tokio::test]
async fn stalled_writer_skips_dependents_and_resumes_at_a_parsed_keyframe() {
    let (sender, queue) = broadcast::channel(media_queue_capacity(60));
    let (requests, mut events) = mpsc::channel(1);
    let mut reader = FrameReader {
        queue,
        requests,
        waiting_for_idr: false,
        last_request: None,
    };
    let delta = Arc::new(frame(VideoFormat::H264, vec![0, 0, 1, 0x41, 1]));
    let idr = Arc::new(frame(VideoFormat::H264, vec![0, 0, 1, 0x65, 2]));
    let send = |frame: &Arc<VideoFrame>| sender.send((Arc::clone(frame), None)).expect("reader");

    // Ten seconds of input with no consumer. Only four frames remain at 60 fps.
    for _ in 0..600 {
        send(&delta);
    }
    assert_eq!(sender.len(), 4);
    assert!(reader.next().now_or_never().is_none());
    assert!(matches!(
        events.try_recv(),
        Ok(VideoChannelEvent::SignalIdr)
    ));
    send(&delta);
    assert!(reader.next().now_or_never().is_none());
    assert!(events.try_recv().is_err());

    // An unacknowledged IDR request must eventually be retried.
    reader.last_request = Some(Instant::now() - Duration::from_secs(2));
    send(&delta);
    assert!(reader.next().now_or_never().is_none());
    assert!(matches!(
        events.try_recv(),
        Ok(VideoChannelEvent::SignalIdr)
    ));
    send(&idr);
    send(&delta);
    drop(sender);
    for expected in [&idr, &delta] {
        let (got, _) = reader.next().await.expect("queued frame");
        assert!(Arc::ptr_eq(&got, expected));
    }
    assert!(reader.next().await.is_none());
}

// Baseline for comparing the original pre-fragmentation copy and vector append.
fn copied_payloads(frame: &VideoFrame, payloader: &mut dyn Payloader) -> Vec<Bytes> {
    let mut packets = Vec::with_capacity(10);
    for buffer in &frame.buffers {
        let offset = if buffer.data.starts_with(&[0, 0, 1]) {
            3
        } else {
            4
        };
        let copy = Bytes::copy_from_slice(&buffer.data[offset..]);
        packets.extend(
            payloader
                .payload(RTP_OUTBOUND_MTU - 12, &copy)
                .expect("reference"),
        );
    }
    packets
}

#[test]
fn single_nal_shares_its_storage_and_fragmented_keyframes_match_the_original_packets() {
    for (format, mut codec, config, picture) in [
        (
            VideoFormat::H264,
            Box::new(H264Payloader::default()) as Box<dyn Payloader>,
            vec![0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 1],
            0x65,
        ),
        (
            VideoFormat::H265,
            Box::new(H265Payloader::default()) as Box<dyn Payloader>,
            vec![0, 0, 1, 0x40, 1, 0, 0, 0, 1, 0x42, 1, 0, 0, 1, 0x44, 1],
            0x26,
        ),
    ] {
        for prefix in [vec![0, 0, 1], vec![0, 0, 0, 1]] {
            let mut data = prefix.clone();
            data.extend([picture, 1, 2, 3]);
            let small = frame(format, data.clone());
            let packets = packetize(&small, format, &mut *codec).expect("single NAL");
            assert_eq!(packets.len(), 1);
            assert_eq!(
                packets[0].as_ptr(),
                small.buffers[0].data[prefix.len()..].as_ptr()
            );

            let mut large = config.clone();
            large.extend(data);
            large.resize(128 * 1024, 0x42);
            let large = frame(format, large);
            let baseline = copied_payloads(&large, &mut *codec.clone());
            assert!(baseline.len() > 100);
            assert_eq!(
                packetize(&large, format, &mut *codec).expect("fragments"),
                baseline
            );
        }
    }
}

#[test]
#[ignore = "local timing comparison, run in release mode with --ignored --nocapture"]
fn compare_h264_packetization() {
    use std::hint::black_box;
    let mut data = vec![0, 0, 0, 1, 0x41];
    data.resize(64 * 1024 + 4, 0x42);
    let frame = frame(VideoFormat::H264, data);
    let mut codec = H264Payloader::default();
    for copied in [true, false, false, true] {
        let start = Instant::now();
        for _ in 0..4096 {
            black_box(if copied {
                copied_payloads(&frame, &mut codec)
            } else {
                packetize(&frame, VideoFormat::H264, &mut codec).expect("packetization")
            });
        }
        eprintln!(
            "4096 x 64 KiB H.264, copied={copied}, elapsed={:?}",
            start.elapsed()
        );
    }
}
