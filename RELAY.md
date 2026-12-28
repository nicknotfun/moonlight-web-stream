# Streaming through a dedicated relay

The browser connects to the relay, which runs a Moonlight client connected to Sunshine. Each hop can contribute delay. Build this fork’s web files and server from the same commit. Upstream release downloads contain the upstream client and server.

## Mouse control during a stream

Open the sidebar, expand **Mouse tuning**, choose a capture option and click **Lock Mouse**. Start with 1.00× sensitivity and the 4 ms WebRTC interval. The current capture result appears briefly over the stream and remains in **Stats details** while locked. Releasing the lock restores the previous mouse mode.

| Capture setting | What happens |
| --- | --- |
| Prefer raw (default) | Requests [unadjusted movement](https://developer.mozilla.org/en-US/docs/Web/API/Element/requestPointerLock). A browser that explicitly rejects this option gets one standard attempt. A denied permission ends the request. |
| Raw only | Requires a successful option-aware request and an active lock on the stream. Legacy or unverified capture is released. |
| Standard | Uses the normal browser movement and scales it to the stream resolution. The client OS may apply acceleration. |

At 1.00×, raw capture forwards browser movement counts directly. It bypasses client acceleration and video-size scaling. The host OS and the game can still transform the input. Browser support varies by platform. A browser that ignores the option or returns no promise gets an **unverified** status. High-frequency [pointer updates](https://developer.mozilla.org/en-US/docs/Web/API/Element/pointerrawupdate_event) are used only during confirmed raw lock when the browser emits them. Otherwise the viewer uses mouse movement events.

- **Shift+F7** decreases sensitivity by 0.05× and **Shift+F9** increases it by 0.05× while locked. The range is 0.10× to 3.00×. Both relative motion and point-and-drag preserve fractional movement.
- **Shift+F8** releases the mouse and opens the controls. Adjust capture, sensitivity, Y inversion, wheel steps or WebRTC interval, then click **Lock Mouse** again. Escape also releases capture according to the browser's fullscreen rules.
- The browser remembers capture, gain, inversion and interval for this origin. Wheel changes apply to this session. **Reset** restores pointer defaults and the wheel setting from stream startup.
- A new WebRTC burst can leave immediately. The interval targets 1, 2, 4 or 8 ms between subsequent relative motion reports. Try 2 ms on a stable path if the 4 ms setting feels slow. Lower values can cost more CPU and bandwidth. Browser timers can run late. Movement is submitted before a click, but separate unordered channels can arrive out of order.

## Getting sound

After the stream opens, click or tap the video or use the sidebar. If playback stalls, select **Restart audio** in the sidebar to reconnect the browser player to the current audio track. This leaves the game, video and microphone alone.

In **Stats details**, **Playback** reports the state of the browser player. When the browser provides WebRTC energy counters, **Decoded audio** shows the interval RMS level in dBFS. Values closer to zero are louder. If it reports **Silence** while the game should be audible, check the host's game volume and Sunshine capture device. If the level moves and playback says **Playing**, check the client tab mute, system mixer and output device. **Audio concealed** shows the fraction of samples the browser synthesized to cover missing data. These readings stay in the browser.

## Reading the overlay

Open the stream sidebar and select **Stats**. Choose **Stats details** for the rolling latency percentile, counters, audio timing and playback components. Click **Stats** again to turn sampling off. A dash means the measurement is unavailable or warming up. An actual zero stays visible.

| Reading | How to use it |
| --- | --- |
| WebRTC path | The selected ICE candidate types run from browser to relay. `host` means a local interface, `srflx` a server-reflexive address, `prflx` a peer-reflexive address and `relay` a TURN allocation. The panel excludes addresses. |
| Client ↔ relay RTT | WebRTC uses the selected candidate pair’s [latest STUN round trip](https://developer.mozilla.org/en-US/docs/Web/API/RTCIceCandidatePairStats/currentRoundTripTime). WebSocket uses a matched ping and pong, which includes any reverse proxy and queuing on that connection. |
| Relay ↔ host RTT | Latest measured time between dispatching a reliable control command and processing its matching host acknowledgment. This includes local scheduling. Values below one millisecond show two decimal places. |
| Host median / p95 · 30 s | Median and nearest-rank 95th percentile of control RTTs over the last 30 seconds, up to 65,536 samples per connection. The window builds from the first sample and excludes retransmitted commands. |
| Host RTT deviation | Smoothed absolute deviation of the control RTT in milliseconds. |
| Host processing | Mean of the available Sunshine frame timings in the previous WebRTC reporting interval. Only appears when the host supplies it. |
| Jitter | Variation in inbound video packet arrival times. Compare spikes with buffer growth and freezes. |
| Buffer / decode | Mean [jitter buffer residence](https://developer.mozilla.org/en-US/docs/Web/API/RTCInboundRtpStreamStats/jitterBufferDelay) per emitted video frame and decoder time per decoded frame. |
| Receive to decode | Mean time from a frame’s first RTP packet arriving at the browser through decoding. It already includes buffering and decoding, as described in [the processing delay definition](https://developer.mozilla.org/en-US/docs/Web/API/RTCInboundRtpStreamStats/totalProcessingDelay). |
| Loss / dropped frames | Video packet loss percentage during the sample interval, followed by the browser’s cumulative dropped frames for the current stream. A frame and a packet are different units. |
| Client median / p95 · 30 s | Median and 95th percentile of client RTT readings during the last 30 seconds, shown after 20 samples. A browser may reuse its previous RTT for several samples. |
| Mouse lock | Current lock result and relative sensitivity. This row appears while captured. |
| Moves / sends per s | Relative movement reports entering the WebRTC sender and packets it submitted per second. Counts follow browser coalescing and sensitivity rounding. They do not measure the mouse hardware polling rate. |
| Move wait · avg / max | Mean and peak time the oldest movement in each sent batch waited in the browser queue during this sample. Excludes network and video delay. Stale batches dropped under pressure do not contribute. |
| Video and audio rates | Incoming payload rates. WebRTC shows received resolution and decoded FPS. WebSocket shows requested resolution and received video messages per second. |

**RTTs + host + receive** adds the two round trips, reported host processing and browser receive-to-decode time. It is a partial estimate for an input traveling out and a frame coming back. Inputs, frames and network probes are sampled independently. Game simulation, rendering, relay scheduling, presentation and screen scanout can add more delay. Keep buffer and decode out of the sum because they overlap the receive measurement. When host processing is unavailable, the panel labels the smaller sum **RTTs + receive**. A network-only sum appears if only the two RTTs are available.

For an input-to-screen measurement, record a physical input and its visible response together at a known frame rate. Count the camera frames between them, multiply by 1,000 and divide by the camera FPS. Repeat several times and compare the median with the overlay.

## Performance and recovery

Mouse stats are local counters and times. They store no movement coordinates or clicks. The overlay pauses in background tabs. WebRTC retains at most four unsent pointer batches for up to 30 ms. WebSocket uses a single 1 ms batching timer and sends the first movement of a burst immediately.

WebRTC uses short, bounded queues for pending audio and video. At 60 fps the relay holds up to four pending video frames. After eviction it skips dependent frames until a keyframe. The in-flight frame, network buffers and keyframe recovery can add delay. WebSocket setup has a 30-second deadline and a stalled writer can end the stream. Client cleanup stops the microphone even if permission arrives after disconnection.

To reproduce the local comparisons, run `npm test` for simulated WebRTC timing and overlay updates. After building the WebAssembly bindings, run `node --test --test-isolation=none tests/ws_input.bench.mjs` for WebSocket replay. Run `cargo test --locked --release compare_h264_packetization -- --ignored --nocapture` to compare H.264 packetization. Use a physical input and camera for end-to-end timing.

## Operational changes

- The browser gets ICE configuration as authenticated, non-cacheable JSON from `GET /api/host/stream/webrtc`. The same permissions apply to offers and ICE updates. The browser accepts a session URL only under the configured API origin and stream prefix. Keep API requests on one origin without redirects.
- Candidate updates wait for the answer and are sent in order, with one bounded retry. **Auto** can use WebSocket when WebRTC setup fails and the account allows WebSocket. The active transport appears in the overlay.
- With WebRTC stats open, the browser creates `moonlight.stats.v1` on the existing peer. The relay publishes timing fields approximately once a second and skips congested sends. Stale host readings expire after three seconds. No additional listener, public port or third-party analytics service is needed.
- Both transports request video encryption on the Sunshine hop when the host supports it. Confirm negotiation before relying on it.
- Password changes, role reassignment and deletion revoke the affected Moonlight sessions. Session-backed streams check their original session before forwarding and about every ten seconds. Auth by forwarded headers or default user has no Moonlight session to recheck. A separate identity provider’s logout may leave the Moonlight session valid.
- On Unix, keep the JSON state in a **private, writable directory**. The server replaces a regular file using a synced, owner-only temporary file in the same directory. Mount the directory if using containers. A symlink or single-file mount prevents replacement. Keep room for two snapshots.
- The fork limits diagnostic data and removes the optional Venator log exporter. Protect server, reverse proxy and browser logs as sensitive records.

## HTTP/2

The recommended build accepts HTTP/1.1 and WebSocket upgrades on the private origin. Use [HAProxy HTTP/2 over TLS](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/protocol-support/http/) for the browser and, where present, the authenticated connection between proxies. Offer `h2,http/1.1` via ALPN for normal requests. Route [WebSocket upgrades](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/protocol-support/websocket/) over HTTP/1.1 unless every hop supports the same extended CONNECT protocol. Apply identical authentication, origin checks and certificate verification to both paths. WebRTC media uses its own transport.

The optional `http2` Cargo feature enables native [Actix HTTP/2](https://docs.rs/actix-web/latest/actix_web/struct.HttpServer.html) for direct TLS deployments. The current Actix dependency selects `h2` 0.3.27, which is covered by [RUSTSEC-2026-0258](https://rustsec.org/advisories/RUSTSEC-2026-0258.html). Keep this feature off for production pending a patched compatible dependency. It remains in the lockfile. Inspect the actual build with `cargo tree --locked -e normal`.

## Relay timing dependencies

The server uses local Cargo patches for [Moonlight protocol and Tokio](https://github.com/MrCreativ3001/moonlight-common-rust/tree/a61d76c01a406cfc68dfa88cdeb2e653600089cd) and [rusty_enet 0.4.1](https://crates.io/crates/rusty_enet/0.4.1). The original sources and licenses are in `vendor/`. The server reads a monotonic clock on dispatch and ACK reception. ENet keeps sub-millisecond values through smoothing and rounds only for its protocol timers. Overlay measurements use the original samples. No extra network probes are sent. When updating Moonlight, rebase these patches alongside the pinned revision.

## Build and verify

Use the [upstream build prerequisites](README.md#building), Node 26 and npm 11 as specified in `package.json`, a current Rust toolchain, Clang and the `wasm32-unknown-unknown` target.

```sh
npm ci --ignore-scripts
npm test
npm run build
./node_modules/.bin/tsc --noEmit
cargo fmt --all -- --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --workspace
cargo build --locked --release
```

For a release, put `target/release/web-server` next to `static/` containing the contents of `dist/`. Preserve the previous binary, assets, JSON state and configuration for rollback. Test sign-in, WebRTC, WebSocket, input, audio, revocation and reconnection before switching a production service.
