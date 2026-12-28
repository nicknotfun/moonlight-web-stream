import assert from "node:assert/strict"
import test from "node:test"
import { WebSocketStats } from "../web/stream/transport/ws_stats.ts"

const wire = { rtt_ms: 0, rtt_variance_ms: 0.02, rtt_median_ms: 0.12, rtt_p95_ms: 0.31 }

function fixture() {
    const stats = new WebSocketStats()
    const sent = []
    const sample = now => stats.sample(id => sent.push(id), now)
    return { stats, sent, sample }
}

test("WebSocket counts received frames and payloads over the actual elapsed interval", () => {
    const { stats, sample } = fixture()
    stats.videoMessage(1000)
    assert.deepEqual(sample(0), {})
    for (let i = 0; i < 30; i++) stats.videoMessage(20006)
    for (let i = 0; i < 50; i++) stats.audioMessage(161)
    assert.deepEqual(sample(500), {
        currentFps: 60,
        videoBitrateMbps: 9.6,
        audioBitrateKbps: 128
    })
    stats.videoMessage(6)
    stats.audioMessage(1)
    assert.deepEqual(sample(1000), { currentFps: 0, videoBitrateMbps: 0, audioBitrateKbps: 0 })
})

test("WebSocket preserves both RTT legs and expires old measurements", () => {
    const { stats, sent, sample } = fixture()
    stats.relayRtt(wire, 0)
    assert.deepEqual(sample(0), {
        hostToRelayRttMs: 0, hostToRelayRttVarianceMs: 0.02, hostToRelayRttMedianMs: 0.12, hostToRelayRttP95Ms: 0.31
    })
    stats.pong(sent[0] + 1, 5)
    assert.equal(sample(10).relayToClientRttMs, undefined)
    stats.pong(sent[0], 22.75)
    stats.pong(sent[0], 25)
    assert.equal(sample(100).relayToClientRttMs, 22.75)
    assert.equal(sent.length, 1)
    sample(650)
    assert.equal(sent.length, 2)
    assert.equal(sample(2100).relayToClientRttMs, undefined)
    assert.equal(sample(3000).hostToRelayRttMs, undefined)
})

test("WebSocket retries a missing pong and rejects late replies", () => {
    const { stats, sent, sample } = fixture()
    sample(0)
    for (let t = 100; t < 2000; t += 100) sample(t)
    assert.equal(sent.length, 1)
    sample(2000)
    assert.equal(sent.length, 2)
    assert.notEqual(sent[0], sent[1])
    stats.pong(sent[0], 2001)
    assert.equal(sample(2010).relayToClientRttMs, undefined)
    stats.pong(sent[1], 2025)
    assert.equal(sample(2050).relayToClientRttMs, 25)
    sample(2600)
    stats.pong(sent[2], 4700)
    assert.equal(sample(4750).relayToClientRttMs, undefined)
})

test("WebSocket resets samples and probes on detach and ignores a long gap", () => {
    const { stats, sent, sample } = fixture()
    stats.relayRtt(wire, 0)
    sample(10)
    stats.videoMessage(1000)
    stats.reset()
    assert.deepEqual(sample(20), {})
    assert.notEqual(sent[0], sent[1])
    stats.pong(sent[0], 21)
    assert.equal(sample(40).relayToClientRttMs, undefined)
    stats.videoMessage(5000)
    assert.deepEqual(sample(9000), {})
    stats.relayRtt({ ...wire, rtt_p95_ms: NaN }, 9000)
    stats.relayRtt({ ...wire, rtt_median_ms: Infinity }, 9000)
    assert.deepEqual(sample(9000), {})
})

test("A closed socket during a ping does not freeze or reject a sample", () => {
    const { stats, sent, sample } = fixture()
    assert.deepEqual(stats.sample(() => { throw Error("closed") }, 0), {})
    sample(500)
    assert.equal(sent.length, 1)
})
