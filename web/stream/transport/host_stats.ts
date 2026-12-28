const HOST_MAX_AGE_MS = 3000

// The relay can optionally publish its own RTT to the streaming host.
// A missing or unsupported channel must never block the browser's ICE stats.
export class HostStats {
    private attempted = false
    private channel: RTCDataChannel | null = null
    private latest: { rtt: number, variance: number, median: number, p95: number, processing?: number, time: number } | null = null

    sample(peer: RTCPeerConnection, now = performance.now()): Record<string, number> {
        if (peer.connectionState !== "connected") {
            this.latest = null
            return {}
        }
        if (!this.attempted) this.open(peer)

        const sample = this.latest
        if (!sample || this.channel?.readyState !== "open") return {}
        const age = now - sample.time
        if (age < 0 || age >= HOST_MAX_AGE_MS) return {}
        const report: Record<string, number> = {
            hostToRelayRttMs: sample.rtt,
            hostToRelayRttMedianMs: sample.median,
            hostToRelayRttP95Ms: sample.p95,
            hostToRelayRttVarianceMs: sample.variance
        }
        if (sample.processing != null) report.hostProcessingMs = sample.processing
        return report
    }

    reset() {
        this.close()
        this.attempted = false
    }

    private open(peer: RTCPeerConnection) {
        this.attempted = true
        let channel: RTCDataChannel
        try {
            channel = peer.createDataChannel("moonlight.stats.v1", { ordered: false, maxRetransmits: 0 })
        } catch {
            // An unavailable data channel stays disabled until the next reset.
            return
        }
        this.channel = channel
        channel.onclose = channel.onerror = () => {
            if (this.channel === channel) this.close()
        }
        channel.onmessage = ({ data }) => {
            if (this.channel !== channel || peer.connectionState !== "connected" || channel.readyState !== "open") return
            if (typeof data !== "string" || data.length > 256) return
            try {
                const { rtt_ms: rtt, rtt_variance_ms: variance, rtt_median_ms: median,
                    rtt_p95_ms: p95, host_processing_ms: processing } = JSON.parse(data)
                if ([rtt, variance, median, p95].every(ms => Number.isFinite(ms) && ms >= 0) && p95 >= median) {
                    this.latest = { rtt, variance, median, p95, time: performance.now() }
                    if (Number.isFinite(processing) && processing >= 0) this.latest.processing = processing
                }
            } catch {
                // Ignore malformed messages without extending the last sample's lifetime.
            }
        }
    }

    private close() {
        const channel = this.channel
        this.channel = this.latest = null
        if (!channel) return
        channel.onmessage = channel.onclose = channel.onerror = null
        try {
            channel.close()
        } catch {
            // The peer may already be shutting down.
        }
    }
}
