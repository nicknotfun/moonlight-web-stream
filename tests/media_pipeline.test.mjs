import assert from "node:assert/strict"
import test from "node:test"
import { probeWorkerPipeline } from "../web/stream/pipeline/worker_probe.ts"
import { readWebSocketFrame } from "../web/stream/video/ws_frame.ts"

const pipeline = { pipes: ["VideoDecoderPipe"] }
const unavailable = { environmentSupported: false }

function probe(postMessage) {
    const worker = {
        postMessage,
        terminated: 0,
        terminate() { this.terminated++ },
    }
    return { worker, result: probeWorkerPipeline(pipeline, () => worker) }
}

test("worker probes preserve codec support, ignore diagnostics and release the worker", async () => {
    const info = { environmentSupported: true, supportedVideoCodecs: { h264: true } }
    const { worker, result } = probe(function (message) {
        assert.deepEqual(message, { checkSupport: pipeline })
        this.onmessage({ data: { log: "checking" } })
        this.onmessage({ data: { checkSupport: info } })
    })
    assert.deepEqual(await result, info)
    assert.equal(worker.terminated, 1)
})

test("unsupported or failed workers leave other playback options available", async () => {
    assert.deepEqual(await probeWorkerPipeline(pipeline, () => null), unavailable)
    assert.deepEqual(await probeWorkerPipeline(pipeline, () => { throw Error("blocked") }), unavailable)
    for (const send of [
        function () { throw Error("cannot post") },
        function () { this.onerror(new Event("error", { cancelable: true })) },
        function () { this.onmessageerror() },
        function () { this.onmessage({ data: null }) },
        function () { this.onmessage({ data: { checkSupport: {} } }) },
    ]) {
        const { worker, result } = probe(send)
        assert.deepEqual(await result, unavailable)
        assert.equal(worker.terminated, 1)
    }
})

test("a silent capability probe is terminated after three seconds", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { worker, result } = probe(() => {})
    t.mock.timers.tick(2999)
    await Promise.resolve()
    assert.equal(worker.terminated, 0)
    t.mock.timers.tick(1)
    assert.deepEqual(await result, unavailable)
    assert.equal(worker.terminated, 1)
})

test("WebSocket video uses the original payload with the channel and header excluded", () => {
    const message = Uint8Array.of(2, 1, 0x01, 0x02, 0x03, 0x04, 0xaa, 0xbb)
    const frame = readWebSocketFrame(message.subarray(1), 0x01020204)
    assert.equal(frame.type, "key")
    assert.equal(frame.timestampMicroseconds, 0x01020304)
    assert.equal(frame.durationMicroseconds, 256)
    assert.equal(frame.data.buffer, message.buffer)
    assert.deepEqual(frame.data, Uint8Array.of(0xaa, 0xbb))
})

test("empty and truncated frames are skipped and clock rollover keeps duration valid", () => {
    const packet = Uint8Array.of(0, 0, 0, 0, 3, 1)
    for (let size = 0; size <= 5; size++) {
        assert.equal(readWebSocketFrame(packet.subarray(0, size), 0), null)
    }
    const frame = readWebSocketFrame(packet, 0xfffffff0)
    assert.equal(frame.type, "delta")
    assert.equal(frame.timestampMicroseconds, 3)
    assert.equal(frame.durationMicroseconds, 0)
})
