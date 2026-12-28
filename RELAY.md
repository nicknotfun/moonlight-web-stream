# Streaming through a dedicated relay

The browser connects to the relay, which runs a Moonlight client connected to Sunshine. Each hop can contribute delay. Build this fork’s web files and server from the same commit. Upstream release downloads contain the upstream client and server.

## Reading the overlay

Open the stream sidebar and select **Stats**. Choose **Stats details** for the rolling latency percentile, counters, audio timing and playback components. Click **Stats** again to turn sampling off. A dash means the measurement is unavailable or warming up. An actual zero stays visible.

| Reading | How to use it |
| --- | --- |
| WebRTC path | The selected ICE candidate types run from browser to relay. `host` means a local interface, `srflx` a server-reflexive address, `prflx` a peer-reflexive address and `relay` a TURN allocation. The panel excludes addresses. |
| Client ↔ relay RTT | WebRTC uses the selected candidate pair’s [latest STUN round trip](https://developer.mozilla.org/en-US/docs/Web/API/RTCIceCandidatePairStats/currentRoundTripTime). WebSocket uses a matched ping and pong, which includes any reverse proxy and queuing on that connection. |
| Relay ↔ host RTT | Moonlight’s smoothed control-channel RTT to the host, sampled in whole milliseconds. The variance field is the control protocol’s variation estimate. |
| Host processing | Mean of the available Sunshine frame timings in the previous WebRTC reporting interval. Only appears when the host supplies it. |
| Jitter | Variation in inbound video packet arrival times. Compare spikes with buffer growth and freezes. |
| Buffer / decode | Mean [jitter buffer residence](https://developer.mozilla.org/en-US/docs/Web/API/RTCInboundRtpStreamStats/jitterBufferDelay) per emitted video frame and decoder time per decoded frame. |
| Receive to decode | Mean time from a frame’s first RTP packet arriving at the browser through decoding. It already includes buffering and decoding, as described in [the processing delay definition](https://developer.mozilla.org/en-US/docs/Web/API/RTCInboundRtpStreamStats/totalProcessingDelay). |
| Loss / dropped frames | Video packet loss percentage during the sample interval, followed by the browser’s cumulative dropped frames for the current stream. A frame and a packet are different units. |
| Client RTT p95 | The 95th percentile of client RTT readings during the last 30 seconds, shown after 20 samples. A browser may reuse its previous RTT for several samples. |
| Video and audio rates | Incoming payload rates. WebRTC shows received resolution and decoded FPS. WebSocket shows requested resolution and received video messages per second. |

**RTTs + host + receive** adds the two round trips, reported host processing and browser receive-to-decode time. It is a partial estimate for an input traveling out and a frame coming back. Inputs, frames and network probes are sampled independently. Game simulation, rendering, relay scheduling, presentation and screen scanout can add more delay. Keep buffer and decode out of the sum because they overlap the receive measurement. When host processing is unavailable, the panel labels the smaller sum **RTTs + receive**. A network-only sum appears if only the two RTTs are available.

For an input-to-screen measurement, record a physical input and its visible response together at a known frame rate. Count the camera frames between them, multiply by 1,000 and divide by the camera FPS. Repeat several times and compare the median with the overlay.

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
