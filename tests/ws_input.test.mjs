import assert from "node:assert/strict"
import test from "node:test"
import { WebSocketInput } from "../web/stream/transport/ws_input.ts"

const move = (deltaX, deltaY = 0) => ({ tag: "MouseMoveRelative", inner: { deltaX, deltaY } })
const click = { tag: "MouseButton" }
const at = x => ({ tag: "MouseMoveAbsolute", inner: { x } })

function fixture(t) {
    let now = 0
    let open = true
    const pending = new Map()
    const sent = []
    const timers = new Map()
    const counts = { scheduled: 0, nativeInputs: 0, drains: 0 }
    t.mock.method(performance, "now", () => now)
    t.mock.method(globalThis, "setTimeout", (callback, delay) => {
        const id = counts.scheduled++
        timers.set(id, { callback, at: now + delay })
        return id
    })
    t.mock.method(globalThis, "clearTimeout", id => timers.delete(id))
    function advance(time, runTimers = true) {
        now = time
        if (runTimers) {
            for (const [id, timer] of timers) {
                if (timer.at > now) continue
                timers.delete(id)
                timer.callback()
            }
        }
    }
    const batcher = {
        batchInput(packet) {
            counts.nativeInputs++
            if (packet.tag === "DuplicateKey") return []
            if (packet.tag === "MouseMoveAbsolute" || packet.tag === "MouseScroll") {
                pending.set(packet.tag, packet)
                return []
            }
            return [packet]
        },
        isDirty() { return pending.size > 0 },
        removeBatchedInputs() {
            counts.drains++
            const packets = [...pending.values()]
            pending.clear()
            return packets
        }
    }
    const input = new WebSocketInput(batcher, () => open, packet => sent.push(packet), move)
    return { input, sent, timers, counts, advance, setOpen(value) { open = value } }
}

test("WebSocket handles 8,000 polls in one second with one timer at most and no lost motion", t => {
    const { input, sent, advance, timers, counts } = fixture(t)
    // Previously each poll started a 1 ms timer and called both native
    // batchInput and removeBatchedInputs, even if another timer had drained it.
    for (let i = 0; i < 8000; i++) {
        advance(i / 8)
        input.send(move(1, -2))
        assert.ok(timers.size <= 1)
        if (i === 0) assert.deepEqual(sent, [move(1, -2)])
    }
    advance(1001)
    assert.equal(timers.size, 0)
    assert.deepEqual(counts, { scheduled: 1000, nativeInputs: 0, drains: 0 })
    assert.equal(sent.length, 1001)
    assert.equal(sent.reduce((x, packet) => x + packet.inner.deltaX, 0), 8000)
    assert.equal(sent.reduce((y, packet) => y + packet.inner.deltaY, 0), -16000)
    assert.ok(sent.every(packet => packet.inner.deltaX <= 8))
})

test("WebSocket flushes motion before clicks and schedules no key or controller drains", t => {
    const { input, sent, timers, counts, advance } = fixture(t)
    input.send(at(1))
    input.send(at(2))
    input.send(at(3))
    input.send(click)
    assert.deepEqual(sent, [at(1), at(3), click])
    assert.equal(timers.size, 0)
    for (let i = 0; i < 1000; i++) {
        input.send({ tag: "ControllerState" })
        input.send({ tag: "Keyboard" })
        input.send({ tag: "DuplicateKey" })
    }
    advance(10)
    assert.equal(counts.scheduled, 1)
    assert.equal(sent.length, 2003)
})

test("WebSocket flushes signed movement before overflow even with throttled timers", t => {
    const { input, sent, advance, timers } = fixture(t)
    input.send(move(1))
    input.send(move(32767, -32768))
    input.send(move(10, -1))
    advance(5, false)
    input.send(move(1, -1))
    assert.deepEqual(sent, [move(1), move(32767, -32768), move(11, -2)])
    assert.equal(timers.size, 0)
})

test("WebSocket reset drops only pending motion before button release", t => {
    const { input, sent, advance, timers } = fixture(t)
    const scroll = { tag: "MouseScroll" }
    input.send(move(1))
    input.send(move(2))
    input.send(at(100))
    input.send(scroll)
    input.resetPointer()
    input.send(click)
    input.send(move(3))
    advance(10)
    assert.deepEqual(sent, [move(1), scroll, click, move(3)])
    assert.equal(timers.size, 0)
})

test("WebSocket close cancels pending work and never buffers stale controls", t => {
    const { input, sent, timers, counts, setOpen, advance } = fixture(t)
    setOpen(false)
    input.send(click)
    input.sendRaw(click)
    setOpen(true)
    input.send(move(2))
    input.send(move(3))
    const stale = [...timers.values()][0]
    input.close()
    input.close()
    assert.equal(timers.size, 0)
    stale.callback()
    for (let i = 0; i < 8000; i++) input.send(click)
    input.sendRaw(click)
    advance(500)
    assert.equal(counts.nativeInputs, 0)
    assert.deepEqual(sent, [move(2)])
})
