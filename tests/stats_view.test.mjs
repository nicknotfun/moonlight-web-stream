import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { StreamStats } from "../web/stream/stats.ts"
import { renderStats, setStatsExpanded } from "../web/stream/stats_view.ts"

function pageFixture(t) {
    const page = new EventTarget()
    const previous = globalThis.document
    globalThis.document = page
    t.after(() => {
        if (previous === undefined) delete globalThis.document
        else globalThis.document = previous
    })
    return page
}

function overlayFixture(t) {
    const page = pageFixture(t)
    const ops = { elements: 0, texts: 0, writes: 0, clears: 0 }
    class Box {
        children = []
        className = ""
        append(...items) { for (const child of items) this.appendChild(child) }
        appendChild(child) { this.children.push(child); child.parent = this }
        remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1) }
        replaceChildren() { ops.clears++; this.children = [] }
    }
    page.createElement = () => { ops.elements++; return new Box() }
    page.createTextNode = text => {
        ops.texts++
        return {
            get data() { return text },
            set data(value) { text = value; ops.writes++ }
        }
    }
    const root = new Box()
    root.hidden = true
    const classes = new Set()
    root.classList = {
        contains: name => classes.has(name),
        toggle: (name, show) => show ? classes.add(name) : classes.delete(name)
    }
    const rows = () => Object.fromEntries(root.children.map(row => row.children.map(cell => cell.children[0].data)))
    const data = {
        transportName: "webrtc", videoPipeline: "video", audioPipeline: "audio",
        audio: { audioContextBaseLatencyMs: 8, audioContextOutputLatencyMs: 4 }, video: {},
        transport: {
            codec: "AV1", resolution: "1920×1080", currentFps: 60, videoBitrateMbps: 10,
            networkRttMs: 7, hostToRelayRttMs: 1, totalProcessingDelayPerFrameMs: 8,
            hostProcessingMs: 4, framesDecoded: 60
        }
    }
    return { data, root, rows, ops }
}

test("120 updates allocate just the visible rows and only write changed values", t => {
    const { root, data, ops } = overlayFixture(t)
    for (const expanded of [false, true]) {
        setStatsExpanded(root, expanded)
        renderStats(root, data)
        const baseline = { ...ops }
        const rowCount = expanded ? 22 : 10
        assert.equal(ops.elements, rowCount * 3)
        assert.equal(ops.texts, rowCount * 2)
        renderStats(root, data)
        assert.deepEqual(ops, baseline)

        for (let i = 1; i < 120; i++) {
            data.transport.networkRttMs++
            data.transport.framesDecoded += 30
            renderStats(root, data)
        }
        // RTT, combined estimate, and (only in the expanded view) decoded frames.
        assert.deepEqual(ops, { ...baseline, writes: baseline.writes + 119 * (expanded ? 3 : 2) })
    }
})

test("details toggle immediately, optional rows disappear and disabling clears cached data", t => {
    const { root, data, rows } = overlayFixture(t)
    renderStats(root, data)
    assert.equal(root.hidden, false)
    assert.equal(rows().Renderer, undefined)
    setStatsExpanded(root, true)
    assert.equal(rows().Renderer, "video")
    delete data.transport.hostProcessingMs
    renderStats(root, data)
    assert.equal(rows()["Host processing"], undefined)
    assert.equal(rows()["RTTs + receive"], "16.0 ms")
    assert.equal(root.children.filter(row => row.className === "stats-detail").length, 12)
    setStatsExpanded(root, false)
    assert.equal(rows().Renderer, undefined)
    renderStats(root, null)
    setStatsExpanded(root, true)
    assert.equal(root.hidden, true)
    assert.equal(root.children.length, 0)
})

test("hidden tabs suspend polling, discard pending reports and resume only if enabled", async t => {
    const page = pageFixture(t)
    const hide = hidden => {
        page.hidden = hidden
        page.dispatchEvent(new Event("visibilitychange"))
    }
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const stats = new StreamStats()
    let calls = 0, complete
    const reports = []
    stats.onUpdate = report => reports.push(report)
    stats.setTransport({
        implementationName: "webrtc",
        getStats() { calls++; return new Promise(done => { complete = done }) }
    })
    hide(true)
    stats.toggle()
    assert.equal(calls, 0)
    hide(false)
    assert.equal(calls, 1)
    hide(true)
    complete({ networkRttMs: 4 })
    await setImmediate()
    assert.equal(reports.filter(Boolean).length, 0)
    hide(false)
    complete({ networkRttMs: 9 })
    await setImmediate()
    assert.equal(reports.at(-1).transport.networkRttMs, 9)
    hide(true)
    t.mock.timers.tick(60000)
    assert.equal(calls, 2)
    stats.setEnabled(false)
    const before = reports.length
    hide(false)
    assert.equal(reports.length, before)
    assert.equal(calls, 2)
})

test("details distinguish player state from decoded audio level and concealment", t => {
    const { data, root, rows } = overlayFixture(t)
    data.audio.playbackState = "Blocked"
    Object.assign(data.transport, { audioRms: 0.5, audioConcealedPercent: 2.5 })
    renderStats(root, data)
    assert.equal(rows().Playback, undefined)
    setStatsExpanded(root, true)
    assert.equal(rows().Playback, "Blocked")
    assert.equal(rows()["Decoded audio"], "-6.0 dBFS")
    assert.equal(rows()["Audio concealed"], "2.5%")
    data.audio.playbackState = "Playing"
    data.transport.audioRms = 0
    data.transport.audioConcealedPercent = 0
    renderStats(root, data)
    assert.equal(rows().Playback, "Playing")
    assert.equal(rows()["Decoded audio"], "Silence")
    assert.equal(rows()["Audio concealed"], undefined)
    data.transportName = "websocket"
    renderStats(root, data)
    assert.equal(rows().Playback, "Playing")
    assert.equal(rows()["Decoded audio"], undefined)
})

test("mouse capture and relative sender timing are local detail rows", t => {
    const { data, root, rows } = overlayFixture(t)
    data.mouseCapture = "Raw input · 1.00×"
    Object.assign(data.transport, { relativeMovesPerSecond: 950, relativeSendsPerSecond: 245,
        moveWaitMeanMs: 2.41, moveWaitMaxMs: 4 })
    renderStats(root, data)
    assert.equal(rows()["Mouse lock"], undefined)
    setStatsExpanded(root, true)
    assert.equal(rows()["Mouse lock"], "Raw input · 1.00×")
    assert.equal(rows()["Moves / sends per s"], "950 / 245")
    assert.equal(rows()["Move wait · avg / max"], "2.4 ms / 4.0 ms")
})
