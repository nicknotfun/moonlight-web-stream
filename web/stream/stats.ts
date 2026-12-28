import type { Pipe } from "./pipeline/index"
import type { Transport } from "./transport/index"

export type StatValue = string | number
type Stats = Record<string, StatValue>

export type StreamStatsData = {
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
    private rtts: { time: number, value: number }[] = []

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

    private restart() {
        ++this.generation
        if (this.timer != null) clearTimeout(this.timer)
        this.timer = null
        this.transport?.resetStats?.()
        this.rtts = []
        this.onUpdate?.(null)
        if (this.enabled && this.transport) {
            void this.sample(this.transport, this.generation)
        }
    }

    private recordRtt(values: Stats) {
        const now = performance.now()
        this.rtts = this.rtts.filter(sample => now - sample.time < WINDOW_MS)
        const value = values.networkRttMs ?? values.relayToClientRttMs
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return
        this.rtts.push({ time: now, value })
        // Summarize observed samples, never synthetic per-packet latencies.
        if (this.rtts.length >= 20) {
            const sorted = this.rtts.map(sample => sample.value).sort((a, b) => a - b)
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
