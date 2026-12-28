import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { Script } from "node:vm"
import ts from "typescript"

// Load the browser modules against per-test fakes, without generated WASM,
// network connections, a real permission prompt or global browser shims.
function browserModule(file) {
    const source = readFileSync(new URL(`../web/stream/${file}.ts`, import.meta.url), "utf8")
    const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    const script = new Script(ts.transpileModule(source, { compilerOptions }).outputText, { filename: file })
    return (imports, globals) => {
        const exports = {}
        script.runInNewContext({ exports, require: name => imports[name], ...globals })
        return exports
    }
}
const loadStream = browserModule("index")
const loadMicrophone = browserModule("audio/microphone_pipe")
const loadSender = browserModule("audio/rtp_track_sender_pipe")

const response = {
    videoSetup: { codec: "h264", width: 1920, height: 1080 },
    videoType: "videotrack", audioType: "audiotrack", microphoneType: "audiotrack"
}

async function fixture(t, dataTransport = "webrtc", microphone = true) {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const opening = Promise.withResolvers()
    const permission = Promise.withResolvers()
    const track = { stop: t.mock.fn() }
    const media = { getAudioTracks: () => [track], getTracks: () => [track] }
    const getUserMedia = t.mock.fn(() => permission.promise)
    const globals = {
        navigator: { userAgent: "", mediaDevices: { getUserMedia } },
        document: { createElement: () => ({}) }, CustomEvent, EventTarget, setTimeout, clearTimeout,
    }
    const notifications = []
    const notify = { showNotification: text => notifications.push(text) }
    const audioImports = {
        "../../component/notification": notify, "../../util": { globalObject: () => globals },
        "../pipeline/pipes": { addPipePassthrough() {} },
    }
    const { MicrophonePipe } = loadMicrophone(audioImports, globals)
    const { RtpTrackSenderPipe } = loadSender(audioImports, globals)
    const sender = new RtpTrackSenderPipe()
    const replaceTrack = t.mock.fn(async () => {})
    sender.setRtpSender({ replaceTrack })
    const mic = new MicrophonePipe(sender)
    const player = () => ({
        mount: t.mock.fn(), unmount: t.mock.fn(), cleanup: t.mock.fn(), setup: t.mock.fn()
    })
    const audio = player(), video = player()
    const transport = {
        controlStream: {}, close: t.mock.fn(async () => {}),
        async createOffer() {}, async setAnswer() {}, startStream: () => opening.promise,
        connectAudioPipeline: async () => audio, connectVideoPipeline: async () => video,
        connectMicrophonePipeline: t.mock.fn(async () => mic),
    }
    function Transport() { return transport }
    const { Stream } = loadStream({
        "../api": { async apiWebRTCConfiguration() {}, async apiWebRTCOffer() {} },
        "../component/notification": notify,
        "./audio/microphone_pipe": { MicrophonePipe },
        "./audio/pipeline": { selectAudioPipeline: async () => ({}) },
        "./input": { defaultStreamInputConfig: () => ({}), StreamInput: class { setControlStream() {} onStreamStart() {} } },
        "./log": { Logger: class { addInfoListener() {} debug() {} } },
        "./pipeline/index": { gatherPipeInfo: async () => new Map(), pipelineToString: () => "" },
        "./stats": { StreamStats: class { setTransport() {} setEnabled() {} setAudioPipeline() {} setVideoPipeline() {} } },
        "./transport/web_socket": { WebSocketTransport: Transport },
        "./transport/webrtc": { WebRTCTransport: Transport },
        "./video": { emptyVideoCodecs: () => ({}), hasAnyCodec: () => true },
        "./video/pipeline": { querySupportedDataVideoCodecs: async () => ({}), selectVideoPipeline: async () => ({}) }
    }, globals)
    const settings = { dataTransport, microphone, videoCodec: "h264" }
    const permissions = { allow_transport_webrtc: true, allow_transport_websockets: true }
    const stream = new Stream({}, 1, 1, settings, [1920, 1080], permissions)
    t.after(() => stream.stop())
    await setImmediate()
    return { stream, transport, mic, track, audio, video, permission, opening, media, replaceTrack, getUserMedia, notifications }
}

for (const phase of ["open", "host response"]) {
    test(`WebSocket startup expires while waiting for ${phase} and ignores late success`, async t => {
        const { transport, opening, video } = await fixture(t, "websocket")
        if (phase === "host response") opening.resolve()
        await setImmediate()
        t.mock.timers.tick(29999)
        assert.equal(transport.close.mock.callCount(), 0)
        t.mock.timers.tick(1)
        await setImmediate()
        assert.equal(transport.close.mock.callCount(), 1)
        opening.resolve()
        transport.onconnect(response)
        await setImmediate()
        assert.equal(video.mount.mock.callCount(), 0)
    })
}

test("a WebSocket close while opening does not wait for the deadline", async t => {
    const { transport, opening } = await fixture(t, "websocket")
    transport.onclose("failednoconnect")
    await setImmediate()
    assert.equal(transport.close.mock.callCount(), 1)
    opening.reject(Error("closed"))
    await setImmediate()
})

test("WebSocket playback survives the startup deadline and stops normally", async t => {
    const { stream, transport, opening, video } = await fixture(t, "websocket", false)
    opening.resolve()
    transport.onconnect({ ...response, microphoneType: null })
    await setImmediate()
    t.mock.timers.tick(60000)
    await setImmediate()
    assert.equal(video.mount.mock.callCount(), 1)
    assert.equal(transport.close.mock.callCount(), 0)
    await stream.stop()
    assert.equal(video.cleanup.mock.callCount(), 1)
    assert.equal(transport.close.mock.callCount(), 1)
})

test("WebRTC stops capture synchronously and releases each mounted pipeline once", async t => {
    const { stream, transport, audio, video, mic, getUserMedia, permission, media, track, replaceTrack } = await fixture(t)
    transport.onconnect(response)
    await setImmediate()
    assert.equal(stream.getMicrophoneListener(), mic)
    assert.equal(getUserMedia.mock.callCount(), 0)
    mic.onUserInteraction()
    mic.onUserInteraction()
    permission.resolve(media)
    await setImmediate()
    t.mock.timers.tick(60000)
    assert.equal(getUserMedia.mock.callCount(), 1)
    assert.equal(track.stop.mock.callCount(), 0)
    const stopped = stream.stop()
    assert.equal(track.stop.mock.callCount(), 1)
    await stopped
    await stream.stop()
    assert.deepEqual(replaceTrack.mock.calls.map(call => call.arguments[0]), [track, null])
    for (const player of [audio, video]) {
        assert.equal(player.unmount.mock.callCount(), 1)
        assert.equal(player.cleanup.mock.callCount(), 1)
    }
    assert.equal(transport.close.mock.callCount(), 1)
})

test("late permission after peer loss stops all returned tracks without attaching", async t => {
    const { transport, mic, permission, media, track, replaceTrack, notifications } = await fixture(t)
    transport.onconnect(response)
    await setImmediate()
    mic.onUserInteraction()
    transport.onclose("failed")
    await setImmediate()
    const other = { stop: t.mock.fn() }
    media.getTracks = () => [track, other]
    permission.resolve(media)
    await setImmediate()
    assert.equal(track.stop.mock.callCount(), 1)
    assert.equal(other.stop.mock.callCount(), 1)
    assert.deepEqual(replaceTrack.mock.calls.map(call => call.arguments[0]), [null])
    assert.deepEqual(notifications, [])
})

test("failed playback cleans up late audio and microphone pipelines without mounting", async t => {
    const { stream, transport, audio, video, mic, getUserMedia } = await fixture(t)
    const late = Promise.withResolvers()
    transport.connectAudioPipeline = () => late.promise.then(() => audio)
    transport.connectMicrophonePipeline = () => late.promise.then(() => mic)
    video.setup.mock.mockImplementation(() => { throw Error("decoder initialization failed") })
    transport.onconnect(response)
    await setImmediate()
    assert.equal(video.cleanup.mock.callCount(), 1)
    assert.equal(transport.close.mock.callCount(), 1)
    late.resolve()
    await setImmediate()
    assert.equal(audio.mount.mock.callCount(), 0)
    assert.equal(audio.cleanup.mock.callCount(), 1)
    assert.equal(stream.getMicrophoneListener(), null)
    mic.onUserInteraction()
    assert.equal(getUserMedia.mock.callCount(), 0)
})

test("disconnect during decoder setup releases capture even if setup is still pending", async t => {
    const { stream, transport, mic, video, permission, media, track } = await fixture(t)
    const setup = Promise.withResolvers()
    video.setup.mock.mockImplementation(() => setup.promise)
    const completed = [], ended = []
    stream.addInfoListener(event => {
        if (event.detail.type === "streamEnded") ended.push(event.detail.graceful)
        if (event.detail.type === "connectionComplete") completed.push(event)
    })
    transport.onconnect(response)
    await setImmediate()
    mic.onUserInteraction()
    permission.resolve(media)
    await setImmediate()
    transport.onclose("failed")
    await setImmediate()
    assert.equal(track.stop.mock.callCount(), 1)
    assert.equal(video.cleanup.mock.callCount(), 1)
    setup.resolve()
    await setImmediate()
    assert.deepEqual(completed, [])
    assert.deepEqual(ended, [false])
})

test("a rejected sender stops capture and does not expose the browser error", async t => {
    const { transport, mic, replaceTrack, track, permission, media, notifications } = await fixture(t)
    replaceTrack.mock.mockImplementation(async () => { throw Error("sensitive device name") })
    transport.onconnect(response)
    await setImmediate()
    mic.onUserInteraction()
    permission.resolve(media)
    await setImmediate()
    assert.equal(track.stop.mock.callCount(), 1)
    assert.deepEqual(notifications, ["Failed to start microphone"])
})

test("the server cannot opt a client into microphone capture", async t => {
    const { stream, transport } = await fixture(t, "webrtc", false)
    transport.onconnect(response)
    await setImmediate()
    assert.equal(transport.connectMicrophonePipeline.mock.callCount(), 0)
    assert.equal(stream.getMicrophoneListener(), null)
})

test("Web Audio cleanup stops the generated track, context and element", t => {
    const track = { stop: t.mock.fn() }
    const context = {
        close: t.mock.fn(async () => {}),
        createMediaStreamDestination: () => ({ stream: { getTracks: () => [track] } }),
    }
    const element = { setTrack: t.mock.fn(), cleanup: t.mock.fn() }
    const imports = { "../pipeline/pipes": { addPipePassthrough() {} } }
    imports["./audio_context_base"] = browserModule("audio/audio_context_base")(imports, {
        AudioContext: function () { return context }
    })
    const { AudioContextTrackPipe } = browserModule("audio/audio_context_track_pipe")(imports)
    const player = new AudioContextTrackPipe(element)
    player.setup({ sampleRate: 48000 })
    player.cleanup()
    assert.equal(element.setTrack.mock.calls[0].arguments[0], track)
    assert.equal(track.stop.mock.callCount(), 1)
    assert.equal(context.close.mock.callCount(), 1)
    assert.equal(element.cleanup.mock.callCount(), 1)
})

test("audio generator shutdown releases rejected and late samples", async t => {
    const writer = { write: async () => { throw Error("closed") }, abort: t.mock.fn(async () => {}) }
    const track = { writable: { getWriter: () => writer }, stop: t.mock.fn() }
    const element = { setTrack: t.mock.fn(), cleanup: t.mock.fn() }
    const { AudioMediaStreamTrackGeneratorPipe } = browserModule("audio/media_stream_track_generator_pipe")(
        { "../pipeline/pipes": { addPipePassthrough() {} } },
        { MediaStreamTrackGenerator: function () { return track } }
    )
    const player = new AudioMediaStreamTrackGeneratorPipe(element)
    const sample = { close: t.mock.fn() }, late = { close: t.mock.fn() }
    player.submitSample(sample)
    player.cleanup()
    player.submitSample(late)
    await setImmediate()
    for (const action of [writer.abort, track.stop, element.cleanup, sample.close, late.close]) {
        assert.equal(action.mock.callCount(), 1)
    }
})
