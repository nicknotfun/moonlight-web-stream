// Optional after building WASM. Run node --test --test-isolation=none tests/ws_input.bench.mjs
// Simulated event times and real serialization. No browser or network I/O.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import test from "node:test"
import ts from "typescript"
import { initSync } from "../web/uniffi/wasm-bindgen/index.js"
import { WebSocketInput } from "../web/stream/transport/ws_input.ts"

// The generated bindings contain enums that Node's type stripping cannot load.
const bindingsUrl = new URL("../web/uniffi/moonlight_common_bindings.ts", import.meta.url)
const hook = registerHooks({ load(url, context, next) {
    if (url !== bindingsUrl.href) return next(url, context)
    const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
    const source = ts.transpileModule(readFileSync(bindingsUrl, "utf8"), { compilerOptions }).outputText
    return { format: "module", shortCircuit: true, source }
} })
const common = await import(bindingsUrl)
hook.deregister()
initSync({ module: readFileSync(new URL("../web/uniffi/wasm-bindgen/index_bg.wasm", import.meta.url)) })
common.default.initialize()
const config = common.controlPacketConfigNew({
    major: 7, minor: 0, patch: 0, sunshineIdentifier: -1, serverType: common.ServerType.Sunshine
}, true)
config.webState = 0x7001
const relative = (deltaX, deltaY) => new common.ControlPacket.MouseMoveRelative({ deltaX, deltaY })
const events = Array.from({ length: 8000 }, () => new common.ClientInputEvent.MouseMoveRelative({ deltaX: 1, deltaY: -2 }))

test("Compare one simulated second of 8 kHz WebSocket mouse input", t => {
    let now, scheduled, timers
    t.mock.method(performance, "now", () => now)
    t.mock.method(globalThis, "setTimeout", (callback, delay) => {
        const id = scheduled++
        timers.set(id, { callback, at: now + delay })
        return id
    })
    t.mock.method(globalThis, "clearTimeout", id => timers.delete(id))
    function advance(time) {
        now = time
        for (const [id, timer] of timers) {
            if (timer.at > now) break
            timers.delete(id)
            timer.callback()
        }
    }
    function run(legacy) {
        timers = new Map()
        scheduled = 0
        let firstMs, packets = 0, bytes = 0, x = 0, y = 0
        const write = packet => {
            firstMs ??= now
            const payload = common.controlPacketSerialize(config, packet)
            const decoded = common.controlPacketDeserialize(config, common.PacketDirection.ServerBound, payload)
            packets++
            bytes += 1 + payload.byteLength
            x += decoded.inner.deltaX
            y += decoded.inner.deltaY
        }
        const batcher = new common.InputBatcher()
        const input = new WebSocketInput(batcher, () => true, write, relative)
        const drain = () => batcher.removeBatchedInputs().forEach(write)
        for (const [i, event] of events.entries()) {
            advance(i / 8)
            if (legacy) {
                // The previous path never assigned the timeout ID.
                batcher.batchInput(event).forEach(write)
                setTimeout(drain, 1)
            } else input.send(event)
        }
        advance(1001)
        input.close()
        batcher.uniffiDestroy()
        assert.deepEqual([x, y], [8000, -16000])
        return { scheduled, packets, bytes, firstMs }
    }
    const before = run(true), after = run(false)
    t.diagnostic(JSON.stringify({ before, after }))
    assert.ok(after.scheduled < before.scheduled && after.bytes < before.bytes)
    assert.equal(after.firstMs, 0)
})
