type Position = { x: number, y: number, referenceWidth: number, referenceHeight: number }
type Packet =
    | { kind: "relative", dx: number, dy: number }
    | { kind: "absolute", position: Position }
    | { kind: "vertical" | "horizontal", amount: number }
type Batch = { packet: Packet, since: number }

const MAX_PENDING = 4
// Match the relative channel's lifetime. Never replay a stalled burst on reconnect.
const LIFETIME_MS = 30

function fits(value: number) {
    return Number.isInteger(value) && value >= -32768 && value <= 32767
}

export class WebRtcPointer {
    private readonly write: (packet: Packet) => boolean
    private readonly pending: Batch[] = []
    private absolute: Position | null = null
    private lastMove = -Infinity
    private interval = 4
    private timer: ReturnType<typeof setTimeout> | null = null
    private blocked = false
    private closed = false
    private sample: { start: number, moves: number, sends: number, total: number, max: number } | null = null

    constructor(write: (packet: Packet) => boolean) {
        this.write = write
    }

    resetStats() {
        this.sample = null
    }

    // Measure sender queueing only. Retain counts and timings, never directions,
    // coordinates or button values. Sampling stops when the overlay is hidden.
    sampleStats(): Record<string, number> {
        const now = performance.now()
        const last = this.sample
        this.sample = { start: now, moves: 0, sends: 0, total: 0, max: 0 }
        if (!last || now <= last.start) return {}
        const rate = 1000 / (now - last.start)
        return {
            relativeMovesPerSecond: last.moves * rate,
            relativeSendsPerSecond: last.sends * rate,
            ...(last.sends ? { moveWaitMeanMs: last.total / last.sends, moveWaitMaxMs: last.max } : {})
        }
    }

    setInterval(ms: number) {
        if (this.closed || this.interval === ms || ![1, 2, 4, 8].includes(ms)) return
        this.interval = ms
        this.cancelTimer()
        this.drain(performance.now())
    }

    move(dx: number, dy: number) {
        if (this.closed || (!dx && !dy) || !fits(dx) || !fits(dy)) return
        if (this.sample) this.sample.moves++
        this.absolute = null
        const now = performance.now()
        this.expire(now)
        const tail = this.pending[this.pending.length - 1]?.packet
        if (tail?.kind === "relative" && fits(tail.dx + dx) && fits(tail.dy + dy)) {
            tail.dx += dx
            tail.dy += dy
            if (!tail.dx && !tail.dy) this.pending.pop()
        } else {
            // A full signed 16-bit packet must be sent before starting another sum.
            this.enqueue({ kind: "relative", dx, dy }, now)
        }
        this.drain(now)
    }

    position(position: Position) {
        if (this.closed) return
        this.absolute = position
        const now = performance.now()
        this.expire(now)
        if (this.pending[this.pending.length - 1]?.packet.kind === "absolute") this.pending.pop()
        this.enqueue({ kind: "absolute", position }, now)
        this.drain(now)
    }

    scroll(kind: "vertical" | "horizontal", amount: number) {
        if (this.closed || !amount || !Number.isFinite(amount)) return
        const now = performance.now()
        if (this.pending.length) this.drain(now, true, true)
        // A wheel event can exceed the wire range. Bound the work per event.
        let remaining = Math.trunc(amount)
        for (let i = 0; remaining && i < MAX_PENDING; i++) {
            const part = Math.max(-32768, Math.min(32767, remaining))
            const tail = this.pending[this.pending.length - 1]?.packet
            if (tail?.kind === kind && (tail.amount > 0) === (part > 0) && fits(tail.amount + part)) {
                tail.amount += part
            } else {
                this.enqueue({ kind, amount: part }, now)
            }
            remaining -= part
        }
        this.drain(now)
    }

    beforeButton() {
        if (this.closed) return
        // Buttons use a separate channel. Submit earlier motion first, and never
        // turn unsent pre-click movement into a later drag.
        this.blocked = false
        this.drain(performance.now(), true, true)
        if (this.pending.length) this.reset()
    }

    writable() {
        if (this.closed || !this.blocked) return
        this.blocked = false
        this.drain(performance.now(), true)
    }

    frame() {
        if (this.closed) return
        if (!this.pending.length) {
            // Preserve the existing absolute cursor refresh on its lossy channel.
            if (this.absolute) this.write({ kind: "absolute", position: this.absolute })
            return
        }
        this.blocked = false
        this.drain(performance.now(), true)
    }

    reset() {
        this.cancelTimer()
        this.pending.length = 0
        this.absolute = null
        this.blocked = false
        this.lastMove = -Infinity
    }

    close() {
        this.closed = true
        this.resetStats()
        this.reset()
    }

    private enqueue(packet: Packet, since: number) {
        if (this.pending.length === MAX_PENDING) this.pending.shift()
        this.pending.push({ packet, since })
    }

    private expire(now: number) {
        while (this.pending.length && now - this.pending[0].since >= LIFETIME_MS) {
            this.pending.shift()
            this.blocked = false
        }
    }

    private drain(now: number, sendAbsolute = false, force = false) {
        this.expire(now)
        if (this.blocked && this.pending.length) return
        this.blocked = false
        while (this.pending.length) {
            const { packet, since } = this.pending[0]
            // A later wheel or mode transition must not overtake an earlier batch.
            if (this.pending.length === 1 && !force) {
                if (packet.kind === "absolute" && !sendAbsolute) break
                if (packet.kind === "relative") {
                    const remaining = this.lastMove + this.interval - now
                    if (remaining > 0) {
                        if (this.timer === null) {
                            const timer = setTimeout(() => {
                                if (this.timer !== timer) return
                                this.timer = null
                                this.drain(performance.now())
                            }, Math.ceil(remaining))
                            this.timer = timer
                        }
                        return
                    }
                }
            }
            if (!this.write(packet)) {
                // Retry on open, bufferedamountlow, or the next frame.
                this.blocked = true
                break
            }
            this.pending.shift()
            if (packet.kind === "relative") {
                this.lastMove = now
                if (this.sample) {
                    const wait = now - since
                    this.sample.sends++
                    this.sample.total += wait
                    this.sample.max = Math.max(this.sample.max, wait)
                }
            }
        }
        this.cancelTimer()
    }

    private cancelTimer() {
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
    }
}
