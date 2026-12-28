import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { Script } from "node:vm"
import ts from "typescript"

function load(name, globals) {
    const source = readFileSync(new URL("../web/stream/audio/" + name + ".ts", import.meta.url), "utf8")
    const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    const exports = {}
    new Script(ts.transpileModule(source, { compilerOptions }).outputText).runInNewContext({
        exports, require: () => ({ addPipePassthrough() {} }), ...globals
    })
    return exports
}

function playerFixture(t) {
    const track = { enabled: true, muted: false, readyState: "live", stop: t.mock.fn() }
    const audio = {
        classList: { add() {} }, readyState: 4, paused: true, volume: 1,
        play: t.mock.fn(async function() { this.paused = false }),
        pause() { this.paused = true }
    }
    const { AudioElementPlayer } = load("audio_element", {
        document: { createElement: () => audio },
        MediaStream: class { constructor(tracks) { this.track = tracks[0] } }
    })
    const player = new AudioElementPlayer()
    const status = async () => {
        const stats = {}
        await player.reportStats(stats)
        return stats.playbackState
    }
    return { player, track, audio, status }
}

test("a blocked gesture can be retried and a live audio restart leaves the receiver intact", async t => {
    const { player, audio, track, status } = playerFixture(t)
    player.setTrack(track)
    assert.equal(await status(), "Muted")
    audio.play.mock.mockImplementationOnce(async () => { throw { name: "NotAllowedError" } })
    player.onUserInteraction()
    await setImmediate()
    assert.equal(await status(), "Blocked")
    player.onUserInteraction()
    assert.equal(await status(), "Playing")
    player.onUserInteraction()
    assert.equal(audio.play.mock.callCount(), 2)
    const prior = audio.srcObject
    player.onUserInteraction(true)
    assert.notEqual(audio.srcObject, prior)
    assert.equal(audio.srcObject.track, track)
    audio.pause()
    player.onUserInteraction()
    assert.equal(await status(), "Playing")
    player.cleanup()
    assert.equal(audio.srcObject, null)
    assert.equal(track.stop.mock.callCount(), 0)
})

test("a delayed track honors activation and a stale play rejection cannot undo recovery", async t => {
    const { player, audio, track, status } = playerFixture(t)
    const first = Promise.withResolvers()
    audio.play.mock.mockImplementationOnce(() => first.promise)
    player.onUserInteraction()
    player.setTrack(track)
    assert.equal(audio.play.mock.callCount(), 1)
    player.onUserInteraction(true)
    first.reject({ name: "AbortError" })
    await setImmediate()
    assert.equal(await status(), "Playing")
})

test("a gesture resumes a suspended Web Audio output and reaches the downstream player", async t => {
    const downstream = { onUserInteraction: t.mock.fn() }
    const { AudioContextBasePipe } = load("audio_context_base", {
        AudioContext: class {
            state = "suspended"
            async resume() { this.state = "running" }
            async close() { this.state = "closed" }
        }
    })
    const player = new AudioContextBasePipe("test", downstream)
    player.setup({ sampleRate: 48000 })
    player.onUserInteraction(true)
    assert.equal(player.getAudioContext().state, "running")
    assert.equal(downstream.onUserInteraction.mock.calls[0].arguments[0], true)
    player.cleanup()
})
