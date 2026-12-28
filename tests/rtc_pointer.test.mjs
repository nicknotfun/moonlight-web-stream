import assert from "node:assert/strict"
import test from "node:test"
import { WebRtcPointer } from "../web/stream/transport/rtc_pointer.ts"

function fixture(t) {
    let now = 0
    let writable = true
    const sent = []
    const timers = new Map()
    let nextTimer = 0
    t.mock.method(performance, "now", () => now)
    t.mock.method(globalThis, "setTimeout", (callback, delay) => {
        assert.equal(timers.size, 0, "only one trailing timer per sender")
        const id = nextTimer++
        timers.set(id, { callback, due: now + delay })
        return id
    })
    t.mock.method(globalThis, "clearTimeout", id => timers.delete(id))
    const pointer = new WebRtcPointer(packet => {
        if (writable) sent.push({ time: now, ...packet })
        return writable
    })
    return {
        pointer, sent, timers,
        at(time, runTimers = true) {
            if (runTimers) {
                for (const [id, timer] of timers) {
                    if (timer.due > time) continue
                    timers.delete(id)
                    now = Math.max(now, timer.due)
                    timer.callback()
                }
            }
            now = time
        },
        block() { writable = false },
        open() { writable = true; pointer.writable() }
    }
}

const position = { x: 75, y: 140, referenceWidth: 800, referenceHeight: 600 }

test("relative motion leads immediately and each accumulated delta leaves exactly once", t => {
    const { pointer, sent, at } = fixture(t)
    pointer.move(1, -2)
    at(1)
    pointer.move(3, 1)
    pointer.move(2, -3)
    at(2)
    pointer.frame()
    pointer.writable()
    assert.equal(sent.length, 1)
    at(4)
    pointer.frame()
    assert.deepEqual(sent, [
        { time: 0, kind: "relative", dx: 1, dy: -2 },
        { time: 4, kind: "relative", dx: 5, dy: -2 }
    ])
    pointer.move(-5, 2)
    pointer.move(5, -2)
    at(9)
    pointer.move(0, 0)
    pointer.frame()
    assert.equal(sent.length, 2)
})

test("wheel, click and position changes flush earlier motion without a later duplicate", t => {
    const { pointer, sent, at } = fixture(t)
    pointer.move(1, 0)
    pointer.move(2, 0)
    pointer.scroll("horizontal", 0)
    assert.equal(sent.length, 1)
    pointer.scroll("vertical", -120)
    pointer.move(3, 0)
    pointer.beforeButton()
    sent.push({ kind: "button" })
    pointer.move(4, 0)
    pointer.position(position)
    pointer.beforeButton()
    sent.push({ kind: "button" })
    pointer.move(5, 0)
    at(5)
    pointer.frame()
    assert.deepEqual(sent.map(p => p.dx ?? p.amount ?? p.kind),
        [1, 2, -120, 3, "button", 4, "absolute", "button", 5])
})

test("absolute cursor refresh uses the latest position and stops on relative input", t => {
    const { pointer, sent } = fixture(t)
    pointer.position({ ...position, x: 2 })
    pointer.position(position)
    pointer.frame()
    pointer.frame()
    pointer.move(1, 2)
    pointer.frame()
    assert.deepEqual(sent.map(p => p.position ?? p.kind), [position, position, "relative"])
})

test("a writable channel or frame retries only unsent input in order", t => {
    const { pointer, sent, block, open, at } = fixture(t)
    block()
    pointer.move(2, 3)
    pointer.move(1, -2)
    pointer.scroll("horizontal", 120)
    pointer.scroll("vertical", -120)
    pointer.move(4, 0)
    at(8)
    assert.equal(sent.length, 0)
    open()
    open()
    pointer.frame()
    at(12)
    assert.deepEqual(sent.map(p => p.dx ?? p.amount), [3, 120, -120, 4])
    assert.equal(sent[0].dy, 1)
    block()
    pointer.move(2, 0)
    at(17)
    pointer.beforeButton()
    open()
    at(30)
    assert.equal(sent.length, 4, "stalled motion must not become a drag")
})

test("backpressure cannot build an unbounded queue or replay expired movement", t => {
    const { pointer, sent, block, open, at } = fixture(t)
    block()
    for (let i = 0; i < 10000; i++) pointer.scroll("vertical", 1)
    open()
    assert.deepEqual(sent.map(p => p.amount), [10000])
    sent.length = 0
    block()
    for (let i = 0; i < 10000; i++) pointer.scroll("vertical", i % 2 ? 1 : -1)
    open()
    assert.equal(sent.length, 4)
    sent.length = 0
    block()
    pointer.move(123, 4)
    at(31)
    open()
    pointer.frame()
    assert.equal(sent.length, 0)
    pointer.move(1, 0)
    assert.equal(sent[0].dx, 1)
})

test("a signed 16-bit boundary splits the batch without wrapping or dropping an axis", t => {
    const { pointer, sent, at } = fixture(t)
    pointer.move(1, 0)
    pointer.move(32767, -32768)
    pointer.move(3, -1)
    at(4)
    pointer.scroll("vertical", 40000)
    pointer.scroll("horizontal", -40000)
    assert.deepEqual(sent.slice(0, 3).map(p => [p.dx, p.dy]), [[1, 0], [32767, -32768], [3, -1]])
    assert.deepEqual(sent.slice(3).map(p => p.amount), [32767, 7233, -32768, -7232])
})

test("live pacing changes reschedule the pending tail, and reset or close cancels it", t => {
    const { pointer, sent, timers, at } = fixture(t)
    pointer.setInterval(8)
    pointer.move(1, 0)
    at(1)
    pointer.move(2, 0)
    pointer.setInterval(2)
    at(2)
    pointer.move(3, 0)
    pointer.setInterval(8)
    at(4)
    assert.equal(sent.length, 2)
    pointer.setInterval(1)
    pointer.move(4, 0)
    pointer.reset()
    pointer.move(5, 0)
    pointer.move(6, 0)
    const late = [...timers.values()][0].callback
    pointer.close()
    pointer.close()
    late()
    pointer.move(7, 0)
    pointer.writable()
    pointer.frame()
    at(100)
    assert.equal(timers.size, 0)
    assert.deepEqual(sent.map(p => [p.time, p.dx]), [[0, 1], [2, 2], [4, 3], [4, 5]])
})

test("incoming events and animation frames honor the deadline if timer callbacks stall", t => {
    const { pointer, sent, timers, at } = fixture(t)
    pointer.move(1, 0)
    at(1)
    pointer.move(2, 0)
    at(5, false)
    pointer.move(3, 0)
    at(6)
    pointer.move(4, 0)
    at(11, false)
    pointer.frame()
    assert.equal(timers.size, 0)
    assert.deepEqual(sent.map(p => [p.time, p.dx]), [[0, 1], [5, 5], [11, 4]])
})

// Simulate one second of uniform polling. Measure only time waiting in the
// browser sender. Neither network delivery nor end-to-end latency is modeled.
for (const hz of [125, 1000, 8000]) {
    test(`relative motion at ${hz} Hz conserves input with bounded dispatch delay`, t => {
        const { pointer, sent, at } = fixture(t)
        for (let index = 0; index < hz; index++) {
            at(index * 1000 / hz)
            pointer.move(1, -1)
        }
        at(1001)
        const delays = []
        for (const { dx, dy, time } of sent) {
            assert.equal(dx, -dy)
            for (let i = 0; i < dx; i++) delays.push(time - delays.length * 1000 / hz)
        }
        assert.equal(delays.length, hz)
        assert.ok(Math.min(...delays) >= 0 && Math.max(...delays) <= 4)
        assert.ok(sent.length <= 251)
        const mean = samples => samples.reduce((a, b) => a + b) / samples.length
        const frameWait = fps => mean(delays.map((_, i) =>
            (Math.floor(i * fps / hz) + 1) * 1000 / fps - i * 1000 / hz))
        assert.ok(mean(delays) < frameWait(120))
        t.diagnostic(`${sent.length} packets, mean wait ${mean(delays).toFixed(2)} ms, frame batching at 60/120 Hz ${frameWait(60).toFixed(2)}/${frameWait(120).toFixed(2)} ms`)
    })
}

test("local samples count relative motion and measure age of the first move in each sent batch", t => {
    const { pointer, at } = fixture(t)
    pointer.move(9, 0)
    assert.deepEqual(pointer.sampleStats(), {})
    at(1)
    pointer.move(2, 0)
    at(2)
    pointer.move(3, 0)
    at(4)
    at(9)
    pointer.move(-2, 0)
    at(500)
    assert.deepEqual(pointer.sampleStats(), {
        relativeMovesPerSecond: 6, relativeSendsPerSecond: 4, moveWaitMeanMs: 1.5, moveWaitMaxMs: 3
    })
    at(1000)
    assert.deepEqual(pointer.sampleStats(), { relativeMovesPerSecond: 0, relativeSendsPerSecond: 0 })
    pointer.resetStats()
    pointer.move(1, 2)
    at(1100)
    assert.deepEqual(pointer.sampleStats(), {})
})
