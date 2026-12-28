import assert from "node:assert/strict"
import test from "node:test"
import { rendererCodec, WebRTCStats } from "../web/stream/transport/rtc_stats.ts"

const report = (...items) => new Map(items.map(item => [item.id, item]))
const video = {
    type: "inbound-rtp", id: "video", kind: "video", ssrc: 42, codecId: "av1", transportId: "ice",
    timestamp: 1000, bytesReceived: 100000, packetsReceived: 98, packetsLost: 2,
    framesDecoded: 60, totalDecodeTime: 1, totalProcessingDelay: 2,
    jitterBufferDelay: 1, jitterBufferEmittedCount: 55
}

test("uses the actual inbound codec and transport despite other reports and redacts the route", () => {
    const out = new WebRTCStats().sample(report(
        { type: "candidate-pair", id: "selected", currentRoundTripTime: 0.042,
          localCandidateId: "local", remoteCandidateId: "remote" },
        { type: "local-candidate", id: "local", candidateType: "host", protocol: "udp",
          address: "192.0.2.1", port: 5000 },
        { type: "remote-candidate", id: "remote", candidateType: "srflx", address: "198.51.100.1" },
        { type: "codec", id: "av1", mimeType: "video/AV1", sdpFmtpLine: "private" },
        { ...video, jitter: 0.004, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 59,
          framesDropped: 3, freezeCount: 1, lastPacketReceivedTimestamp: 990 },
        { ...video, id: "old", ssrc: 41, codecId: "h264", lastPacketReceivedTimestamp: 970 },
        { ...video, id: "repair", codecId: "repair-codec", lastPacketReceivedTimestamp: 999 },
        { type: "codec", id: "repair-codec", mimeType: "video/rtx" },
        { type: "codec", id: "h264", mimeType: "video/H264" },
        { type: "transport", id: "ice", selectedCandidatePairId: "selected" },
        { type: "transport", id: "other", selectedCandidatePairId: "other-pair" },
        { type: "candidate-pair", id: "other-pair", currentRoundTripTime: 0.7, nominated: true }
    ))
    assert.deepEqual(out, {
        icePath: "host → srflx (UDP)", networkRttMs: 42, networkJitterMs: 4,
        codec: "AV1", resolution: "1920×1080", currentFps: 59,
        framesDecoded: 60, framesDropped: 3, freezeCount: 1, packetsLost: 2, packetsReceived: 98
    })
})

test("supports an explicit selected pair without guessing between nominated pairs", () => {
    const stats = new WebRTCStats()
    const pair = { id: "pair", type: "candidate-pair", nominated: true, currentRoundTripTime: 0.025 }
    assert.deepEqual(stats.sample(report(pair)), {})
    assert.deepEqual(stats.sample(report({ ...pair, selected: true })), { networkRttMs: 25 })
    assert.deepEqual(stats.sample(report(
        { ...pair, selected: true }, { ...pair, id: "other", selected: true }
    )), {})
    assert.deepEqual(stats.sample(report(
        { ...pair, selected: true, localCandidateId: "a", remoteCandidateId: "b" },
        { id: "a", candidateType: "host", protocol: "udp" },
        { id: "b", candidateType: "198.51.100.1" }
    )), { networkRttMs: 25 })
})

test("computes interval metrics from each media clock and the correct denominators", () => {
    const stats = new WebRTCStats()
    const audio = { type: "inbound-rtp", id: "audio", kind: "audio", timestamp: 750, bytesReceived: 2000 }
    stats.sample(report(video, audio))
    const out = stats.sample(report(
        { ...video, timestamp: 1500, bytesReceived: 700000, packetsReceived: 197, packetsLost: 3,
          framesDecoded: 90, totalDecodeTime: 1.093, totalProcessingDelay: 2.360,
          jitterBufferDelay: 1.208, jitterBufferEmittedCount: 81 },
        { ...audio, timestamp: 1750, bytesReceived: 18000 }
    ))
    assert.equal(out.videoBitrateMbps, 9.6)
    assert.equal(out.audioBitrateKbps, 128)
    assert.equal(out.currentFps, 60)
    assert.equal(out.packetLossPercent, 1)
    assert.ok(Math.abs(out.decodeTimePerFrameMs - 3.1) < 1e-8)
    assert.ok(Math.abs(out.totalProcessingDelayPerFrameMs - 12) < 1e-8)
    assert.ok(Math.abs(out.jitterBufferDelayMs - 8) < 1e-8)
})

const audioFrame = {
    type: "inbound-rtp", id: "audio", kind: "audio", ssrc: 6, codecId: "opus", timestamp: 1000,
    totalAudioEnergy: 1, totalSamplesDuration: 4, totalSamplesReceived: 192000, concealedSamples: 0
}

test("audio RMS uses decoded time and distinguishes silence from concealment", () => {
    const stats = new WebRTCStats()
    assert.deepEqual(stats.sample(report(audioFrame)), {})
    const next = { ...audioFrame, timestamp: 2000, totalSamplesDuration: 4.5, totalAudioEnergy: 1.125,
        totalSamplesReceived: 216000, concealedSamples: 240 }
    assert.deepEqual(stats.sample(report(next)), { audioRms: 0.5, audioConcealedPercent: 1 })
    const silent = { ...next, timestamp: 2500, totalSamplesDuration: 5, totalSamplesReceived: 240000 }
    assert.deepEqual(stats.sample(report(silent)), { audioRms: 0, audioConcealedPercent: 0 })
    const lost = { ...silent, timestamp: 3000, totalSamplesDuration: 5.5,
        totalSamplesReceived: 264000, concealedSamples: 24240 }
    assert.deepEqual(stats.sample(report(lost)), { audioConcealedPercent: 100 })
})

test("missing, stale, reset or stalled audio counters do not imply silence", () => {
    for (const change of [{ totalAudioEnergy: undefined }, { totalAudioEnergy: 0 },
        { totalSamplesDuration: 4 }, { totalSamplesDuration: 1 }, { totalSamplesReceived: 192000 }, { totalSamplesReceived: 1 },
        { totalAudioEnergy: Infinity }, { timestamp: 7500 }, { ssrc: 7 }, { codecId: "other" }]) {
        const stats = new WebRTCStats()
        stats.sample(report(audioFrame))
        const next = { ...audioFrame, timestamp: 1500, totalSamplesDuration: 4.5,
            totalSamplesReceived: 216000, ...change }
        assert.equal(stats.sample(report(next)).audioRms, undefined)
    }
})

test("a stalled stream or counter reset does not display stale or nonfinite timings", () => {
    const stats = new WebRTCStats()
    stats.sample(report(video))
    const stalled = stats.sample(report({ ...video, timestamp: 1500 }))
    assert.deepEqual(stalled, {
        framesDecoded: 60, packetsLost: 2, packetsReceived: 98, videoBitrateMbps: 0, currentFps: 0
    })
    const reset = stats.sample(report({
        ...video, timestamp: 2000, framesDecoded: 1, bytesReceived: 0, packetsLost: -1,
        packetsReceived: 3, framesPerSecond: NaN, totalDecodeTime: Infinity, jitter: undefined,
        jitterBufferDelay: 0.2, jitterBufferEmittedCount: 1
    }))
    assert.deepEqual(reset, { framesDecoded: 1, packetsReceived: 3 })
    assert.deepEqual(stats.sample(report(
        { id: "pair", type: "candidate-pair", selected: true, currentRoundTripTime: NaN }
    )), {})
})

test("missing reports, long gaps, duplicate timestamps, codec and SSRC changes invalidate baselines", () => {
    const stats = new WebRTCStats()
    for (const change of [{ timestamp: 7000 }, { timestamp: 1000 }, { codecId: "h264" }, { ssrc: 43 }, { id: "new" }]) {
        stats.sample(report(video))
        const out = stats.sample(report({ ...video, bytesReceived: 200000, timestamp: 1500, ...change }))
        assert.equal(out.videoBitrateMbps, undefined)
        assert.equal(out.currentFps, undefined)
    }
    assert.deepEqual(stats.sample(report()), {})
    assert.equal(stats.sample(report(video)).videoBitrateMbps, undefined)
})

test("renderer setup recognizes negotiated video families without assuming H264", () => {
    assert.equal(rendererCodec("H264"), "h264")
    assert.equal(rendererCodec("H265"), "h265")
    assert.equal(rendererCodec("HEVC"), "h265")
    assert.equal(rendererCodec("AV1"), "av1Main8")
    assert.equal(rendererCodec("RTX"), null)
    assert.equal(rendererCodec(undefined), null)
})
