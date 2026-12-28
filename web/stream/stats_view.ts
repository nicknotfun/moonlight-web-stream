import type { StatValue, StreamStatsData } from "./stats"

type Row = [string, string]
const missing = "—"

function number(value: StatValue, suffix = "", digits = 1) {
    return typeof value === "number" && Number.isFinite(value)
        ? value.toFixed(digits) + suffix : missing
}

function ms(value: StatValue) {
    return number(value, " ms")
}

// Only display named measurements. Raw RTC reports and peer addresses must
// never reach the DOM. Buffer and decode overlap receive-to-decode time.
export function statsView(data: StreamStatsData) {
    const t = data.transport
    const rtc = data.transportName === "webrtc"
    const rtt = rtc ? t.networkRttMs : t.relayToClientRttMs
    const rows: Row[] = [
        ["Client ↔ relay RTT", ms(rtt)],
        ["Relay ↔ host RTT", ms(t.hostToRelayRttMs)]
    ]
    const details: Row[] = []
    if (rtc) {
        if (t.hostProcessingMs != null) rows.push(["Host processing", ms(t.hostProcessingMs)])
        rows.push(
            ["Jitter", ms(t.networkJitterMs)],
            ["Buffer / decode", ms(t.jitterBufferDelayMs) + " / " + ms(t.decodeTimePerFrameMs)],
            ["Receive to decode", ms(t.totalProcessingDelayPerFrameMs)],
            ["Loss / dropped frames", number(t.packetLossPercent, "%", 2) + " / " + number(t.framesDropped, "", 0)]
        )
    }

    // Each RTT approximates the input trip out and video trip back. The sum
    // excludes input sampling, game rendering, relay work and display scanout.
    if (typeof rtt === "number" && typeof t.hostToRelayRttMs === "number") {
        const network = rtt + t.hostToRelayRttMs
        if (rtc && typeof t.totalProcessingDelayPerFrameMs === "number") {
            const partial = network + t.totalProcessingDelayPerFrameMs
            if (typeof t.hostProcessingMs === "number") {
                rows.push(["RTTs + host + receive", ms(partial + t.hostProcessingMs)])
            } else {
                rows.push(["RTTs + receive", ms(partial)])
            }
        } else {
            rows.push(["Combined network RTT", ms(network)])
        }
    }

    details.push(
        ["Client RTT p95 · 30 s", ms(t.clientRttP95Ms)],
        ["Host RTT variance", ms(t.hostToRelayRttVarianceMs)],
        ["Audio", number(t.audioBitrateKbps, " kbps", 0)]
    )
    if (rtc) {
        const count = (v: StatValue) => number(v, "", 0)
        details.push(
            ["Decoded / keyframes", count(t.framesDecoded) + " / " + count(t.keyFramesDecoded)],
            ["Freezes", count(t.freezeCount)],
            ["Packets in / lost", count(t.packetsReceived) + " / " + count(t.packetsLost)],
            ["NACK / PLI / FIR", [t.nackCount, t.pliCount, t.firCount].map(count).join(" / ")],
            ["FEC received", count(t.fecPacketsReceived)]
        )
    }
    if (data.audio.audioContextBaseLatencyMs != null) details.push(["Audio base", ms(data.audio.audioContextBaseLatencyMs)])
    if (data.audio.audioContextOutputLatencyMs != null) details.push(["Audio output", ms(data.audio.audioContextOutputLatencyMs)])
    if (data.videoPipeline) details.push(["Renderer", data.videoPipeline])
    if (data.audioPipeline) details.push(["Player", data.audioPipeline])

    return {
        title: rtc ? "WebRTC" : "WebSocket",
        path: rtc ? String(t.icePath ?? "") : "TCP",
        video: [t.codec, t.resolution].filter(Boolean).join(" · "),
        rate: number(t.currentFps, " fps", 0) + " · " + number(t.videoBitrateMbps, " Mbps"),
        rows, details
    }
}

export function renderStats(element: HTMLElement, data: StreamStatsData | null) {
    element.hidden = !data
    if (!data) {
        element.replaceChildren()
        return
    }
    const view = statsView(data)
    const content = document.createDocumentFragment()
    function addRow([label, value]: Row, className = "") {
        const row = document.createElement("div")
        row.className = className
        const key = document.createElement("span")
        key.textContent = label
        const measurement = document.createElement("strong")
        measurement.textContent = value
        row.append(key, measurement)
        content.appendChild(row)
    }
    addRow([view.title, view.path], "stats-heading")
    addRow([view.video, view.rate], "stats-video")
    for (const row of view.rows) addRow(row)
    for (const row of view.details) addRow(row, "stats-detail")
    element.replaceChildren(content)
}
