import type { ClientInputEvent, ControlPacket, InputBatcherLike } from "../../uniffi/moonlight_common_bindings"

const BATCH_MS = 1

export class WebSocketInput {
    private batcher: InputBatcherLike | null
    private readonly isOpen: () => boolean
    private readonly write: (packet: ControlPacket) => void
    private readonly relative: (dx: number, dy: number) => ControlPacket
    private timer: ReturnType<typeof setTimeout> | null = null
    private nextFlush = 0
    private dx = 0
    private dy = 0
    private buffered = false

    constructor(batcher: InputBatcherLike, isOpen: () => boolean, write: (packet: ControlPacket) => void,
        relative: (dx: number, dy: number) => ControlPacket) {
        this.batcher = batcher
        this.isOpen = isOpen
        this.write = write
        this.relative = relative
    }

    send(input: ClientInputEvent) {
        if (!this.batcher || !this.isOpen()) return
        if (input.tag === "MouseMoveRelative") {
            // Accumulate integer movement without crossing the WASM boundary
            // on every mouse poll. Flush before a signed 16-bit sum overflows.
            const { deltaX, deltaY } = input.inner
            const x = this.dx + deltaX, y = this.dy + deltaY
            if (x < -32768 || x > 32767 || y < -32768 || y > 32767) this.flush()
            this.dx += deltaX
            this.dy += deltaY
        } else {
            const immediate = this.batcher.batchInput(input)
            if (immediate.length) {
                // A click must not overtake the movement that preceded it.
                if (this.timer !== null) this.flush()
                for (const packet of immediate) this.write(packet)
                return
            }
            if (!this.buffered && !this.batcher.isDirty()) return
            this.buffered = true
        }

        // Send isolated movements immediately. Keep one trailing flush per
        // burst, and honor the deadline even if timers are throttled.
        if (performance.now() >= this.nextFlush) this.flush()
        else if (this.timer === null) this.timer = setTimeout(this.onTimer, BATCH_MS)
    }

    sendRaw(packet: ControlPacket) {
        if (!this.batcher || !this.isOpen()) return
        if (this.timer !== null) this.flush()
        this.write(packet)
    }

    private readonly onTimer = () => {
        this.timer = null
        this.flush()
    }

    private flush(discardMotion = false) {
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
        if (!this.batcher || !this.isOpen()) return
        this.nextFlush = discardMotion ? 0 : performance.now() + BATCH_MS
        if (!discardMotion && (this.dx || this.dy)) this.write(this.relative(this.dx, this.dy))
        this.dx = this.dy = 0
        if (this.buffered) {
            this.buffered = false
            for (const packet of this.batcher.removeBatchedInputs()) {
                if (!discardMotion || packet.tag !== "MouseMoveAbsolute") this.write(packet)
            }
        }
    }

    resetPointer() {
        this.flush(true)
    }

    close() {
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
        this.batcher = null
        this.dx = this.dy = 0
    }
}
