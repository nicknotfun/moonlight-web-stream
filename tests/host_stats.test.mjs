import assert from "node:assert/strict"
import test from "node:test"
import { HostStats } from "../web/stream/transport/host_stats.ts"

function fixture(t) {
    const stats = new HostStats()
    const channels = []
    const peer = {
        connectionState: "connected",
        createDataChannel(label, options) {
            const channel = {
                label, options, readyState: "open",
                close() { this.readyState = "closed" }
            }
            channels.push(channel)
            return channel
        }
    }
    t.mock.method(performance, "now", () => 100)
    return { stats, peer, channels, sample: now => stats.sample(peer, now) }
}

const wire = { rtt_ms: 0.116, rtt_variance_ms: 0, rtt_median_ms: 0.12, rtt_p95_ms: 0.31 }
const message = { data: JSON.stringify(wire) }
const reading = { hostToRelayRttMs: 0.116, hostToRelayRttVarianceMs: 0, hostToRelayRttMedianMs: 0.12, hostToRelayRttP95Ms: 0.31 }

test("WebRTC requests host RTT once after connecting and expires it after three seconds", t => {
    const { peer, channels, sample } = fixture(t)
    peer.connectionState = "connecting"
    assert.deepEqual(sample(), {})
    assert.equal(channels.length, 0)
    peer.connectionState = "connected"
    assert.deepEqual(sample(), {})
    const [channel] = channels
    assert.equal(channel.label, "moonlight.stats.v1")
    assert.deepEqual(channel.options, { ordered: false, maxRetransmits: 0 })
    assert.deepEqual(sample(), {}) // Older relays stay silent.
    channel.onmessage(message)
    assert.deepEqual(sample(), reading)
    assert.deepEqual(sample(3099), reading)
    assert.deepEqual(sample(3100), {})
    assert.equal(channels.length, 1)
})

test("WebRTC ignores invalid host RTT messages and discards readings on disconnect", t => {
    const { peer, channels, sample } = fixture(t)
    sample()
    const [channel] = channels
    for (const data of [
        new Uint8Array(8), null, "{", "null", "{}", '{"rtt_ms":2}',
        '{"rtt_ms":-1,"rtt_variance_ms":1}', '{"rtt_ms":0,"rtt_variance_ms":-1}',
        '{"rtt_ms":"2","rtt_variance_ms":0}', '{"rtt_ms":2,"rtt_variance_ms":null}',
        '{"rtt_ms":1e999,"rtt_variance_ms":0}', message.data.padEnd(512),
        JSON.stringify({ ...wire, rtt_p95_ms: 0.01 }), JSON.stringify({ ...wire, rtt_median_ms: -1 }),
        JSON.stringify({ ...wire, rtt_p95_ms: "1" }), JSON.stringify({ ...wire, rtt_ms: "0" })
    ]) {
        channel.onmessage({ data })
        assert.deepEqual(sample(), {})
    }
    channel.onmessage(message)
    assert.deepEqual(sample(), reading)
    peer.connectionState = "disconnected"
    assert.deepEqual(sample(), {})
    channel.onmessage(message)
    peer.connectionState = "connected"
    assert.deepEqual(sample(), {})
    channel.onmessage(message)
    assert.deepEqual(sample(), reading)
})

test("WebRTC disables unavailable or failed channels until reset", t => {
    const { stats, peer, channels, sample } = fixture(t)
    const create = peer.createDataChannel
    let attempts = 0
    peer.createDataChannel = () => { attempts++; throw new Error("unsupported") }
    assert.deepEqual(sample(), {})
    assert.deepEqual(sample(), {})
    assert.equal(attempts, 1)
    peer.createDataChannel = create
    for (const event of ["onerror", "onclose"]) {
        stats.reset()
        sample()
        const channel = channels.at(-1)
        channel.onmessage(message)
        assert.deepEqual(sample(), reading)
        channel[event]()
        assert.deepEqual(sample(), {})
        assert.equal(channels.at(-1), channel)
    }
})

test("WebRTC reset tolerates peer teardown and ignores late callbacks from previous channels", t => {
    const { stats, channels, sample } = fixture(t)
    sample()
    const [old] = channels
    old.onmessage(message)
    const lateMessage = old.onmessage
    const lateClose = old.onclose
    stats.reset()
    assert.equal(old.readyState, "closed")
    assert.deepEqual(sample(), {})
    const current = channels[1]
    lateMessage(message)
    assert.deepEqual(sample(), {})
    current.onmessage(message)
    lateClose()
    assert.deepEqual(sample(), reading)
    current.close = () => { throw new Error("closed peer") }
    stats.reset()
    assert.deepEqual(sample(), {})
})

test("host frame timings only appear while the host supplies them", t => {
    const { channels, sample } = fixture(t)
    sample()
    const [channel] = channels
    for (const value of [0, 4.5, -1, "5", null, undefined]) {
        channel.onmessage({ data: JSON.stringify({ ...wire, host_processing_ms: value }) })
        const expected = typeof value === "number" && value >= 0 ? { ...reading, hostProcessingMs: value } : reading
        assert.deepEqual(sample(), expected)
    }
})
