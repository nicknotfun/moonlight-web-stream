import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { StreamStats } from "../web/stream/stats.ts"
import { statsView } from "../web/stream/stats_view.ts"
import { streamLocation } from "../web/stream/transport/signaling.ts"

function fixture(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const stats = new StreamStats()
    const reports = []
    stats.onUpdate = v => reports.push(v)
    t.after(() => stats.setEnabled(false))
    async function advance(ms = 500) {
        t.mock.timers.tick(ms)
        await setImmediate()
    }
    return { stats, reports, advance }
}

test("stats are opt-in, serialized, and ignore an old transport's late response", async t => {
    const { stats, reports, advance } = fixture(t)
    let resolve
    let calls = 0
    stats.setTransport({
        implementationName: "webrtc",
        getStats() { calls++; return new Promise(done => { resolve = done }) }
    })
    await advance(3000)
    assert.equal(calls, 0)
    stats.toggle()
    await advance(3000)
    assert.equal(calls, 1)
    stats.setTransport({ implementationName: "web_socket", async getStats() { return { currentFps: 60 } } })
    await advance(0)
    resolve({ networkRttMs: 100 })
    await advance(0)
    assert.deepEqual(reports.at(-1).transport, { currentFps: 60 })
    assert.equal(reports.filter(Boolean).length, 1)
    stats.setEnabled(false)
    await advance(3000)
    assert.equal(reports.at(-1), null)
    assert.equal(reports.filter(Boolean).length, 1)
})

test("a renderer failure leaves transport stats intact and old values are removed", async t => {
    const { stats, reports, advance } = fixture(t)
    let ok = true
    stats.setTransport({ implementationName: "webrtc", async getStats() {
        if (ok) return { codec: "H264" }
        throw Error("closed")
    } })
    stats.setAudioPipeline("test", { async reportStats(values) {
        await Promise.resolve()
        values.audioContextBaseLatencyMs = 0
    } })
    stats.setVideoPipeline("closed", { async reportStats() { throw Error("gone") } })
    stats.toggle()
    await advance(0)
    assert.equal(reports.at(-1).transport.codec, "H264")
    assert.equal(reports.at(-1).audio.audioContextBaseLatencyMs, 0)
    ok = false
    await advance()
    assert.deepEqual(reports.at(-1).transport, {})
    stats.setTransport(null)
    await advance()
    assert.equal(reports.at(-1), null)
})

test("sample median and p95 use the last 30 seconds and reset when stats are turned off", async t => {
    const { stats, reports, advance } = fixture(t)
    let now = 0
    t.mock.method(performance, "now", () => now)
    let rtt = 0
    stats.setTransport({ implementationName: "webrtc", async getStats() { return { networkRttMs: ++rtt } } })
    stats.toggle()
    await advance(0)
    for (let i = 1; i < 20; i++) {
        now += 500
        await advance()
    }
    assert.equal(reports.at(-1).transport.clientRttP95Ms, 19)
    assert.equal(reports.at(-1).transport.clientRttMedianMs, 10.5)
    now += 30000
    await advance()
    assert.equal(reports.at(-1).transport.clientRttP95Ms, undefined)
    assert.equal(reports.at(-1).transport.clientRttMedianMs, undefined)
    for (let i = 1; i < 20; i++) await advance()
    assert.equal(reports.at(-1).transport.clientRttP95Ms, 39)
    await advance()
    assert.equal(reports.at(-1).transport.clientRttMedianMs, 31)
    stats.toggle()
    stats.toggle()
    await advance(0)
    assert.equal(reports.at(-1).transport.clientRttP95Ms, undefined)
    assert.equal(reports.at(-1).transport.clientRttMedianMs, undefined)
})

test("host RTT and 30-second summaries keep submillisecond precision on both transports", () => {
    const transport = { hostToRelayRttMs: 0.118, hostToRelayRttVarianceMs: 0.029,
        hostToRelayRttMedianMs: 0.123, hostToRelayRttP95Ms: 0.325, clientRttMedianMs: 5, clientRttP95Ms: 12 }
    for (const transportName of ["webrtc", "web_socket"]) {
        const view = statsView({ video: {}, audio: {}, transportName, transport })
        const rows = Object.fromEntries(view.rows)
        const details = Object.fromEntries(view.details)
        assert.equal(rows["Relay ↔ host RTT"], "0.12 ms")
        assert.equal(rows["Host median / p95 · 30 s"], "0.12 / 0.33 ms")
        assert.equal(details["Client median / p95 · 30 s"], "5.0 / 12.0 ms")
        assert.equal(details["Host RTT deviation"], "0.03 ms")
    }
})

test("latency breakdown avoids double counting and suppresses incomplete estimates", () => {
    const base = { video: {}, audio: {}, transportName: "webrtc" }
    const transport = { networkRttMs: 14.5, hostToRelayRttMs: 2, totalProcessingDelayPerFrameMs: 9,
        jitterBufferDelayMs: 3, decodeTimePerFrameMs: 4, unrecognizedField: "private" }
    const view = () => statsView({ ...base, transport })
    assert.equal(Object.fromEntries(view().rows)["RTTs + receive"], "25.5 ms")
    transport.hostProcessingMs = 3.5
    assert.equal(Object.fromEntries(view().rows)["RTTs + host + receive"], "29.0 ms")
    delete transport.hostToRelayRttMs
    assert.equal(Object.fromEntries(view().rows)["RTTs + host + receive"], undefined)
    assert.equal(Object.fromEntries(view().rows)["RTTs + receive"], undefined)
    assert.doesNotMatch(JSON.stringify(view()), /private|undefined|NaN|Infinity/)
    const ws = statsView({ ...base, transportName: "web_socket",
        transport: { relayToClientRttMs: 10, hostToRelayRttMs: 0 } })
    assert.equal(Object.fromEntries(ws.rows)["Combined network RTT"], "10.0 ms")
    assert.doesNotMatch(JSON.stringify(ws), /decode|ICE|Jitter|processing/)
})

test("stream updates stay under the same API origin and configured prefix", () => {
    const api = "https://stream.example/prefix/api/host/stream/webrtc"
    const resource = "/prefix/api/host/stream/webrtc/42"
    assert.equal(streamLocation(api, resource), api + "/42")
    assert.equal(streamLocation(api, api + "/42"), api + "/42")
    for (const target of [null, "https://other.example" + resource, "/other/42", resource + "/extra",
        resource + "?token=ignored", resource + "#part", "http://stream.example" + resource]) {
        assert.throws(() => streamLocation(api, target))
    }
})
