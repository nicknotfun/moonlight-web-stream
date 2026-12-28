// One accumulator per WebRTC peer. Never store or print the full RTCStatsReport:
// it can contain local and remote network addresses and certificate material.
type Stats = Record<string, number | string>
type Inbound = RTCInboundRtpStreamStats

const MAX_SAMPLE_GAP_MS = 5000
const iceTypes = new Set(["host", "srflx", "prflx", "relay"])
const videoCounters = [
    "framesDecoded", "framesDropped", "keyFramesDecoded", "freezeCount",
    "packetsLost", "packetsReceived", "nackCount", "pliCount", "firCount", "fecPacketsReceived"
] as const

function valid(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function delta(now?: number, before?: number): number | undefined {
    if (valid(now) && valid(before) && now >= before) {
        return now - before
    }
}

function add(out: Stats, key: string, value: number | undefined) {
    if (valid(value)) {
        out[key] = value
    }
}

function selectedPair(report: RTCStatsReport, transportId?: string): RTCIceCandidatePairStats | undefined {
    if (transportId) {
        const transport = report.get(transportId)
        if (transport?.type === "transport" && transport.selectedCandidatePairId) {
            return report.get(transport.selectedCandidatePairId)
        }
    }

    // Some browsers only expose the selected flag on the pair. A nominated
    // pair or the last pair in the report need not be carrying the video.
    const selected = new Set<string>()
    for (const stat of report.values()) {
        if (stat.type === "transport" && stat.selectedCandidatePairId && !transportId) {
            selected.add(stat.selectedCandidatePairId)
        } else if (stat.type === "candidate-pair" && stat.selected === true
            && (!transportId || !stat.transportId || stat.transportId === transportId)) {
            selected.add(stat.id)
        }
    }
    if (selected.size === 1) return report.get(Array.from(selected)[0])
}

function addNetwork(out: Stats, report: RTCStatsReport, transportId?: string) {
    const pair = selectedPair(report, transportId)
    if (pair?.type !== "candidate-pair") return
    if (valid(pair.currentRoundTripTime)) add(out, "networkRttMs", pair.currentRoundTripTime * 1000)

    const local = report.get(pair.localCandidateId)
    const remote = report.get(pair.remoteCandidateId)
    if (iceTypes.has(local?.candidateType) && iceTypes.has(remote?.candidateType)) {
        const protocol = local.protocol === "udp" ? " (UDP)" : local.protocol === "tcp" ? " (TCP)" : ""
        out.icePath = local.candidateType + " → " + remote.candidateType + protocol
    }
}

function intervalMs(now: Inbound, before: Inbound): number | undefined {
    const elapsedMs = now.timestamp - before.timestamp
    // Discard a stale baseline on a suspended tab or a stream change.
    if (now.id !== before.id || now.ssrc !== before.ssrc || now.codecId !== before.codecId
        || !valid(elapsedMs) || elapsedMs === 0 || elapsedMs > MAX_SAMPLE_GAP_MS) return
    return elapsedMs
}

function addAudioInterval(out: Stats, now: Inbound, before: Inbound) {
    const elapsed = intervalMs(now, before)
    if (!elapsed) return
    const bytes = delta(now.bytesReceived, before.bytesReceived)
    if (bytes != null) add(out, "audioBitrateKbps", bytes * 8 / elapsed)

    // A browser can generate replacement samples during a network outage.
    // Don't label fully concealed intervals as decoded silence.
    const samples = delta(now.totalSamplesReceived, before.totalSamplesReceived)
    const concealed = delta(now.concealedSamples, before.concealedSamples)
    if ((now.totalSamplesReceived != null && before.totalSamplesReceived != null && samples == null)
        || (now.concealedSamples != null && before.concealedSamples != null && concealed == null)) return
    if (samples && concealed != null && concealed <= samples) {
        add(out, "audioConcealedPercent", 100 * concealed / samples)
    }
    if (samples === 0 || (concealed && (!samples || concealed >= samples))) return
    if (bytes === 0 && samples == null) return

    const energy = delta(now.totalAudioEnergy, before.totalAudioEnergy)
    const duration = delta(now.totalSamplesDuration, before.totalSamplesDuration)
    if (duration && energy != null) add(out, "audioRms", Math.sqrt(energy / duration))
}

function addVideoInterval(out: Stats, now: Inbound, before: Inbound) {
    const elapsedMs = intervalMs(now, before)
    if (!elapsedMs) return

    const bytes = delta(now.bytesReceived, before.bytesReceived)
    const frames = delta(now.framesDecoded, before.framesDecoded)
    const received = delta(now.packetsReceived, before.packetsReceived)
    const lost = delta(now.packetsLost, before.packetsLost)
    if (bytes != null) add(out, "videoBitrateMbps", bytes * 8 / (elapsedMs * 1000))
    if (received != null && lost != null && received + lost > 0) {
        add(out, "packetLossPercent", lost * 100 / (received + lost))
    }
    if (frames != null && out.currentFps == null) {
        add(out, "currentFps", frames * 1000 / elapsedMs)
    }

    // Processing includes buffering and decoding. These are overlapping measurements.
    const decode = delta(now.totalDecodeTime, before.totalDecodeTime)
    const processing = delta(now.totalProcessingDelay, before.totalProcessingDelay)
    if (frames) {
        if (decode != null) add(out, "decodeTimePerFrameMs", decode * 1000 / frames)
        if (processing != null) add(out, "totalProcessingDelayPerFrameMs", processing * 1000 / frames)
    }
    const emitted = delta(now.jitterBufferEmittedCount, before.jitterBufferEmittedCount)
    const buffer = delta(now.jitterBufferDelay, before.jitterBufferDelay)
    if (emitted && buffer != null) add(out, "jitterBufferDelayMs", buffer * 1000 / emitted)
}

// A MIME type gives the codec family, without a reliable bit-depth profile.
export function rendererCodec(codec: string | number) {
    switch (codec) {
        case "H264": return "h264"
        case "H265":
        case "HEVC": return "h265"
        case "AV1": return "av1Main8"
        default: return null
    }
}

export class WebRTCStats {
    private previousVideo?: Inbound
    private previousAudio?: Inbound

    sample(report: RTCStatsReport): Stats {
        const out: Stats = {}
        let video: Inbound | undefined
        let audio: Inbound | undefined
        // Moonlight has one track per media type. Old SSRCs may linger after a switch.
        for (const stat of report.values()) {
            if (stat.type !== "inbound-rtp") continue
            const kind = stat.kind ?? stat.mediaType
            if (kind === "audio" && (!audio || (stat.lastPacketReceivedTimestamp ?? 0) > (audio.lastPacketReceivedTimestamp ?? 0))) {
                audio = stat
            }
            if (kind !== "video") continue
            const mime = report.get(stat.codecId)?.mimeType
            if (typeof mime === "string" && /^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(mime)) continue
            if (!video || (stat.lastPacketReceivedTimestamp ?? 0) > (video.lastPacketReceivedTimestamp ?? 0)) {
                video = stat
            }
        }
        addNetwork(out, report, video?.transportId)
        if (audio && this.previousAudio) addAudioInterval(out, audio, this.previousAudio)
        this.previousAudio = audio
        const before = this.previousVideo
        this.previousVideo = video
        if (!video) return out

        const codec = video.codecId && report.get(video.codecId)
        if (codec?.type === "codec" && typeof codec.mimeType === "string" && /^video\/(h264|h265|hevc|av1|vp8|vp9)$/i.test(codec.mimeType)) {
            out.codec = codec.mimeType.slice(6).toUpperCase()
        }
        if (valid(video.frameWidth) && valid(video.frameHeight) && video.frameWidth && video.frameHeight) {
            out.resolution = video.frameWidth + "×" + video.frameHeight
        }
        for (const key of videoCounters) add(out, key, video[key])
        add(out, "currentFps", video.framesPerSecond)
        if (valid(video.jitter)) add(out, "networkJitterMs", video.jitter * 1000)
        if (before) addVideoInterval(out, video, before)
        return out
    }
}
