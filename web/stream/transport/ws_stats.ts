// The server samples its host RTT once a second. Keep network legs separate
// and discard measurements that no longer describe an active connection.
const HOST_MAX_AGE_MS = 3000
const PING_INTERVAL_MS = 500
const PING_TIMEOUT_MS = 2000
const MAX_SAMPLE_GAP_MS = 5000

type Measurement = { time: number, rtt: number }
type RelayRtt = { rtt_ms: number, rtt_variance_ms: number, rtt_median_ms: number, rtt_p95_ms: number }

export class WebSocketStats {
    private host: (Measurement & { variance: number, median: number, p95: number }) | null = null
    private client: Measurement | null = null
    private pending: { id: number, sent: number } | null = null
    private nextId = 0

    private start: number | null = null
    private frames = 0
    private videoBytes = 0
    private audioBytes = 0

    reset() {
        this.host = this.client = this.pending = null
        this.start = null
        this.frames = this.videoBytes = this.audioBytes = 0
        // Keep the sequence number so a delayed pong cannot match a new probe.
    }

    videoMessage(size: number) {
        // One message per video frame. Exclude channel, IDR flag and timestamp.
        if (this.start != null && size > 6) {
            this.frames++
            this.videoBytes += size - 6
        }
    }

    audioMessage(size: number) {
        if (this.start != null && size > 1) {
            this.audioBytes += size - 1
        }
    }

    relayRtt(sample: RelayRtt, time = performance.now()) {
        const { rtt_ms: rtt, rtt_variance_ms: variance, rtt_median_ms: median, rtt_p95_ms: p95 } = sample
        if ([rtt, variance, median, p95].every(ms => Number.isFinite(ms) && ms >= 0) && p95 >= median) {
            this.host = { rtt, variance, median, p95, time }
        }
    }

    pong(id: number, time = performance.now()) {
        if (!this.pending || this.pending.id !== id) return
        const rtt = time - this.pending.sent
        this.pending = null
        if (rtt >= 0 && rtt < PING_TIMEOUT_MS) {
            this.client = { rtt, time }
        }
    }

    // Never block the overlay on a network reply. At most one probe is in
    // flight, with no timers or unresolved promises left behind on shutdown.
    sample(sendPing: (id: number) => void, now = performance.now()): Record<string, number> {
        const stats: Record<string, number> = {}
        if (this.start != null) {
            const elapsed = now - this.start
            if (elapsed > 0 && elapsed <= MAX_SAMPLE_GAP_MS) {
                stats.currentFps = this.frames * 1000 / elapsed
                stats.videoBitrateMbps = this.videoBytes * 8 / elapsed / 1000
                stats.audioBitrateKbps = this.audioBytes * 8 / elapsed
            }
        }
        this.start = now
        this.frames = this.videoBytes = this.audioBytes = 0

        if (this.host && now >= this.host.time && now - this.host.time < HOST_MAX_AGE_MS) {
            stats.hostToRelayRttMs = this.host.rtt
            stats.hostToRelayRttMedianMs = this.host.median
            stats.hostToRelayRttP95Ms = this.host.p95
            stats.hostToRelayRttVarianceMs = this.host.variance
        }
        if (this.client && now - this.client.time < PING_TIMEOUT_MS) {
            stats.relayToClientRttMs = this.client.rtt
        }
        if (this.pending && now - this.pending.sent >= PING_TIMEOUT_MS) {
            this.pending = null
        }
        if (!this.pending && (!this.client || now - this.client.time >= PING_INTERVAL_MS)) {
            const id = this.nextId
            this.nextId = (id + 1) >>> 0 // Wire format is u32.
            this.pending = { id, sent: now }
            try {
                sendPing(id)
            } catch {
                // The socket can close during polling.
                this.pending = null
            }
        }
        return stats
    }
}
