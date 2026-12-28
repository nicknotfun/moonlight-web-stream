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

function rttMs(value: StatValue, suffix = " ms") {
    return number(value, suffix, typeof value === "number" && value < 1 ? 2 : 1)
}

function percentiles(median: StatValue, p95: StatValue) {
    return rttMs(median, "") + " / " + rttMs(p95)
}

function count(value: StatValue) {
    return number(value, "", 0)
}

// Only display named measurements. Raw RTC reports and peer addresses must
// never reach the DOM. Buffer and decode overlap receive-to-decode time.
export function statsView(data: StreamStatsData, expanded = true) {
    const t = data.transport
    const rtc = data.transportName === "webrtc"
    const rtt = rtc ? t.networkRttMs : t.relayToClientRttMs
    const rows: Row[] = [
        ["Client ↔ relay RTT", rttMs(rtt)],
        ["Relay ↔ host RTT", rttMs(t.hostToRelayRttMs)]
    ]
    if (t.hostToRelayRttMedianMs != null && t.hostToRelayRttP95Ms != null) {
        rows.push(["Host median / p95 · 30 s", percentiles(t.hostToRelayRttMedianMs, t.hostToRelayRttP95Ms)])
    }
    if (rtc) {
        if (t.hostProcessingMs != null) rows.push(["Host processing", ms(t.hostProcessingMs)])
        rows.push(
            ["Jitter", ms(t.networkJitterMs)],
            ["Buffer / decode", ms(t.jitterBufferDelayMs) + " / " + ms(t.decodeTimePerFrameMs)],
            ["Receive to decode", ms(t.totalProcessingDelayPerFrameMs)],
            ["Loss / dropped frames", number(t.packetLossPercent, "%", 2) + " / " + count(t.framesDropped)]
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
            rows.push(["Combined network RTT", rttMs(network)])
        }
    }

    return {
        title: rtc ? "WebRTC" : "WebSocket",
        path: rtc ? String(t.icePath ?? "") : "TCP",
        video: t.codec && t.resolution ? t.codec + " · " + t.resolution : String(t.codec || t.resolution || ""),
        rate: number(t.currentFps, " fps", 0) + " · " + number(t.videoBitrateMbps, " Mbps"),
        rows, details: expanded ? detailRows(data, rtc) : []
    }
}

function detailRows(data: StreamStatsData, rtc: boolean) {
    const t = data.transport
    const details: Row[] = [
        ["Client median / p95 · 30 s", percentiles(t.clientRttMedianMs, t.clientRttP95Ms)],
        ["Host RTT deviation", rttMs(t.hostToRelayRttVarianceMs)],
        ["Audio", number(t.audioBitrateKbps, " kbps", 0)]
    ]
    if (typeof data.audio.playbackState === "string") details.push(["Playback", data.audio.playbackState])
    if (rtc) {
        if (typeof t.audioRms === "number" && Number.isFinite(t.audioRms) && t.audioRms >= 0) {
            details.push(["Decoded audio", t.audioRms === 0 ? "Silence" : number(20 * Math.log10(t.audioRms), " dBFS")])
        }
        if (typeof t.audioConcealedPercent === "number" && t.audioConcealedPercent > 0) {
            details.push(["Audio concealed", number(t.audioConcealedPercent, "%")])
        }
        details.push(
            ["Decoded / keyframes", count(t.framesDecoded) + " / " + count(t.keyFramesDecoded)],
            ["Freezes", count(t.freezeCount)],
            ["Packets in / lost", count(t.packetsReceived) + " / " + count(t.packetsLost)],
            ["NACK / PLI / FIR", count(t.nackCount) + " / " + count(t.pliCount) + " / " + count(t.firCount)],
            ["FEC received", count(t.fecPacketsReceived)]
        )
    }
    if (data.audio.audioContextBaseLatencyMs != null) details.push(["Audio base", ms(data.audio.audioContextBaseLatencyMs)])
    if (data.audio.audioContextOutputLatencyMs != null) details.push(["Audio output", ms(data.audio.audioContextOutputLatencyMs)])
    if (data.videoPipeline) details.push(["Renderer", data.videoPipeline])
    if (data.audioPipeline) details.push(["Player", data.audioPipeline])

    if (data.mouseCapture) details.push(["Mouse lock", data.mouseCapture])
    if (rtc && t.relativeMovesPerSecond != null) {
        details.push(
            ["Moves / sends per s", count(t.relativeMovesPerSecond) + " / " + count(t.relativeSendsPerSecond)],
            ["Move wait · avg / max", ms(t.moveWaitMeanMs) + " / " + ms(t.moveWaitMaxMs)]
        )
    }
    return details
}

type RenderedRow = { row: HTMLElement, label: Text, value: Text }
const overlays = new WeakMap<HTMLElement, { data: StreamStatsData, rows: RenderedRow[] }>()

function createRow(element: HTMLElement): RenderedRow {
    const row = document.createElement("div")
    const key = document.createElement("span")
    const measurement = document.createElement("strong")
    const label = document.createTextNode("")
    const value = document.createTextNode("")
    key.appendChild(label)
    measurement.appendChild(value)
    row.append(key, measurement)
    element.appendChild(row)
    return { row, label, value }
}

export function setStatsExpanded(element: HTMLElement, show: boolean) {
    element.classList.toggle("stats-expanded", show)
    const overlay = overlays.get(element)
    if (overlay) renderStats(element, overlay.data)
}

export function renderStats(element: HTMLElement, data: StreamStatsData | null) {
    if (!data) {
        if (!element.hidden) element.hidden = true
        if (overlays.delete(element)) element.replaceChildren()
        return
    }
    let overlay = overlays.get(element)
    if (!overlay) {
        overlay = { data, rows: [] }
        overlays.set(element, overlay)
    }
    overlay.data = data
    const view = statsView(data, element.classList.contains("stats-expanded"))
    const rows = overlay.rows
    let index = 0
    // Optional metrics can appear or disappear. Reuse rows by position and
    // update only changed text, including labels when the order shifts.
    function updateRow(label: string, value: string, className = "") {
        const cell = rows[index] ??= createRow(element)
        if (cell.row.className !== className) cell.row.className = className
        if (cell.label.data !== label) cell.label.data = label
        if (cell.value.data !== value) cell.value.data = value
        index++
    }
    updateRow(view.title, view.path, "stats-heading")
    updateRow(view.video, view.rate, "stats-video")
    for (const [label, value] of view.rows) updateRow(label, value)
    for (const [label, value] of view.details) updateRow(label, value, "stats-detail")
    while (rows.length > index) rows.pop()!.row.remove()
    if (element.hidden) element.hidden = false
}
