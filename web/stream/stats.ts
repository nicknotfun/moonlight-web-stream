import type { Pipe } from "./pipeline/index"
import type { Transport } from "./transport/index"

export type StatValue = string | number
type Stats = Record<string, StatValue>

export type StreamStatsData = {
    mouseCapture?: string
    transportName: string
    videoPipeline: string | null
    audioPipeline: string | null
    transport: Stats
    video: Stats
    audio: Stats
}

const POLL_MS = 500
const WINDOW_MS = 30000

async function readPipe(pipe: Pipe | null): Promise<Stats> {
    const values: Stats = {}
    try {
        await pipe?.reportStats?.(values)
        return values
    } catch {
        // A renderer may already be shutting down.
        return {}
    }
}

export class StreamStats {
    onUpdate: ((data: StreamStatsData | null) => void) | null = null
    private enabled = false
    private transport: Transport | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private generation = 0
    private video: { name: string, pipe: Pipe | null } | null = null
    private audio: { name: string, pipe: Pipe | null } | null = null
    private readonly rtts: { time: number, value: number }[] = []
    private readonly sortedRtts: number[] = []

    setTransport(transport: Transport | null) {
        if (this.transport === transport) return
        this.transport?.resetStats?.()
        this.transport = transport
        this.video = this.audio = null
        this.restart()
    }

    setVideoPipeline(name: string, pipe: Pipe | null) {
        this.video = { name, pipe }
    }

    setAudioPipeline(name: string, pipe: Pipe | null) {
        this.audio = { name, pipe }
    }

    setEnabled(enabled: boolean) {
        if (this.enabled === enabled) return
        this.enabled = enabled
        this.restart()
    }

    isEnabled(): boolean {
        return this.enabled
    }

    toggle() {
        this.setEnabled(!this.enabled)
    }

    private readonly restart = () => {
        ++this.generation
        if (this.timer != null) clearTimeout(this.timer)
        this.timer = null
        this.transport?.resetStats?.()
        this.rtts.length = this.sortedRtts.length = 0
        this.onUpdate?.(null)

        // Suspend only the optional stats work in background tabs. A fresh
        // baseline on return avoids counting the hidden interval as latency.
        const page = typeof document !== "undefined" ? document : null
        if (this.enabled && this.transport) {
            page?.addEventListener("visibilitychange", this.restart)
            if (!page?.hidden) void this.sample(this.transport, this.generation)
        } else {
            page?.removeEventListener("visibilitychange", this.restart)
        }
    }

    private recordRtt(values: Stats) {
        const now = performance.now()
        while (this.rtts.length && now - this.rtts[0].time >= WINDOW_MS) this.rtts.shift()
        const value = values.networkRttMs ?? values.relayToClientRttMs
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return
        this.rtts.push({ time: now, value })
        // Summarize observed samples, never synthetic per-packet latencies.
        if (this.rtts.length >= 20) {
            const sorted = this.sortedRtts
            sorted.length = this.rtts.length
            for (let i = 0; i < sorted.length; i++) sorted[i] = this.rtts[i].value
            sorted.sort((a, b) => a - b)
            const mid = Math.floor(sorted.length / 2)
            values.clientRttMedianMs = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
            values.clientRttP95Ms = sorted[Math.ceil(sorted.length * 0.95) - 1]
        }
    }

    private async sample(source: Transport, generation: number) {
        const video = this.video
        const audio = this.audio
        const [transport, videoStats, audioStats] = await Promise.all([
            source.getStats().catch((): Stats => ({})),
            readPipe(video?.pipe ?? null),
            readPipe(audio?.pipe ?? null)
        ])

        // Never display a late report from a previous toggle or transport.
        if (generation !== this.generation) return
        this.recordRtt(transport)
        this.onUpdate?.({
            transportName: source.implementationName,
            transport,
            videoPipeline: video?.name ?? null,
            audioPipeline: audio?.name ?? null,
            video: videoStats,
            audio: audioStats
        })
        if (generation === this.generation) {
            this.timer = setTimeout(() => this.sample(source, generation), POLL_MS)
        }
    }
}
