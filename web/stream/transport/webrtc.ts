import { Api, fetchApi, WebRTCAnswer } from "../../api"
import { StreamKeys } from "../../api_bindings"
import { ActiveGamepads, ClientInputEvent, ClientInputEvent_Tags, ControlPacket, ControlPacketConfig, controlPacketDeserialize, controlPacketSerialize, KeyAction, keyStatesCanStore, keyStatesEmpty, keyStatesSetPressed, MouseButton, MouseButtonAction, PacketDirection, VideoFormats, WebRtcSessionAnswer, webrtcSessionAnswerParse, WebRtcSessionOffer, webrtcSessionOfferApply } from "../../uniffi/moonlight_common_bindings"
import { globalObject, wait } from "../../util"
import { TrackAudioPlayer } from "../audio/index"
import { RtpTrackSenderPipe } from "../audio/rtp_track_sender_pipe"
import { I16_MAX, U16_MAX, U8_MAX } from "../buffer"
import { createControllerPacketBitflags } from "../gamepad"
import { Logger } from "../log"
import { buildPipeline, getPipe, getRootPipe, Pipe, Pipeline, pipelineInputType, pipelineOutputType, pipelineToString } from "../pipeline"
import { StatValue } from "../stats"
import { HostStats } from "./host_stats"
import { IceCandidateQueue } from "./ice_queue"
import { WebRtcPointer } from "./rtc_pointer"
import { rendererCodec, WebRTCStats } from "./rtc_stats"
import { TrackVideoRenderer } from "../video/index"
import { generateControlPacketConfig, IControlStream, Transport, TransportConnectData, TransportOptions, TransportShutdown } from "./index"

export class WebRTCTransport implements Transport {

    readonly implementationName: string = "webrtc"

    readonly controlStream
    onconnect: ((connectData: TransportConnectData) => void) | null = null
    onclose: ((shutdown: TransportShutdown) => void) | null = null

    private logger?: Logger

    private api: Api

    private peer: RTCPeerConnection
    private location: string | null = null

    constructor(api: Api, configuration: RTCConfiguration, logger?: Logger) {
        this.logger = logger

        this.api = api

        // Create peer
        this.peer = new RTCPeerConnection(configuration)
        this.controlStream = new WebRtcControlStream(this.peer)

        // Set Event Listeners
        this.peer.addEventListener("connectionstatechange", this.onStateChange.bind(this))
        this.peer.addEventListener("datachannel", this.onDataChannel.bind(this))
        this.peer.addEventListener("track", this.onTrack.bind(this))

        // Ice Gathering
        this.peer.addEventListener("icecandidate", this.onIceCandidate.bind(this))

        // Add Media
        this.peer.addTransceiver("video", { direction: "recvonly" })
        this.peer.addTransceiver("audio", { direction: "recvonly" })

        // Dummy data channel required so that the answerer knows we accept data channels
        this.peer.createDataChannel("dummy")
    }

    private sdpOfferOptions: WebRtcSessionOffer | null = null
    private sdpAnswer: WebRtcSessionAnswer | null = null

    async createOffer(options: TransportOptions): Promise<string> {
        if (options.microphone) {
            this.logger?.debug("Adding microphone transceiver")
            this.microphoneTransceiver = this.peer.addTransceiver("audio", { direction: "sendonly" })
        }

        this.logger?.debug("Creating webrtc offer")

        let offer = await this.peer.createOffer()
        if (offer.type != "offer") {
            throw `WHEP offer is of type ${offer.type}`
        }

        this.logger?.debug("Setting webrtc local description")
        await this.peer.setLocalDescription(offer)

        // Insert custom options
        this.sdpOfferOptions = {
            ...options
        }
        const sdp = webrtcSessionOfferApply(offer.sdp ?? "", this.sdpOfferOptions)

        return sdp
    }
    async setAnswer(response: WebRTCAnswer): Promise<void> {
        this.location = response.location

        this.sdpAnswer = webrtcSessionAnswerParse(response.answerSdp)
        await this.peer.setRemoteDescription({
            type: "answer",
            sdp: response.answerSdp,
        })
        this.iceQueue.setLocation(response.location)
    }

    private connectData: TransportConnectData | null = null
    private async generateConnectData(): Promise<TransportConnectData> {
        if (this.connectData) {
            return this.connectData
        }

        if (!this.videoStream || !this.audioStream) {
            throw `WebRTC WHEP response didn't contain a video and audio stream! Video: ${this.videoStream != null}, Audio: ${this.audioStream != null}`
        }
        const codec = await this.findOutCodec()

        const audioSettings = this.audioStream.getSettings()

        this.connectData = {
            capabilities: {
                touch: false
            },
            videoType: "videotrack",
            videoSetup: {
                // Assume the requested parameters are correct
                width: this.sdpOfferOptions?.width ?? -1,
                height: this.sdpOfferOptions?.height ?? -1,
                fps: this.sdpOfferOptions?.fps ?? -1,
                codec,
            },
            audioType: "audiotrack",
            audioSetup: {
                channels: audioSettings.channelCount ?? 2,
                sampleRate: audioSettings.sampleRate ?? 48000,
                // TODO
                streams: 0,
                coupledStreams: 0,
                samplesPerFrame: 0,
                mapping: []
            },
            microphoneType: this.sdpAnswer?.microphone ? "audiotrack" : null,
            appName: this.sdpAnswer?.appName ?? "Unknown"
        }
        return this.connectData
    }

    private wasConnected = false
    private onStateChange() {
        if (this.peer.connectionState == "connected") {
            this.generateConnectData().then(connectData => {
                if (this.peer.connectionState !== "connected") return
                this.wasConnected = true
                this.onconnect?.(connectData)
            }).catch(() => {
                this.logger?.debug("Failed to initialize WebRTC tracks")
                this.onclose?.(this.wasConnected ? "failed" : "failednoconnect")
            })
        } else if (this.peer.connectionState == "failed" || this.peer.connectionState == "closed") {
            this.iceQueue.close()
            this.controlStream.close()
            const shutdown = this.wasConnected ? "failed" : "failednoconnect"

            if (this.onclose) {
                this.onclose(shutdown)
            }
        }
    }

    // -- Trickle Ice
    private readonly iceQueue = new IceCandidateQueue(
        (location, trickleIceSdpFrag) => fetchApi(this.api, location, "PATCH", {
            noUrlModify: true,
            trickleIceSdpFrag,
            response: "ignore",
        }, 4000),
        () => this.logger?.debug("Failed to send ICE candidates")
    )

    private onIceCandidate(event: RTCPeerConnectionIceEvent) {
        this.iceQueue.add(event.candidate?.candidate)
    }

    // -- Control Stream / Media
    private onDataChannel(event: RTCDataChannelEvent) {
        const channel = event.channel

        if (channel.label == "moonlight.control") {
            const config = generateControlPacketConfig()

            this.controlStream.setChannel(channel, config)
        }
    }

    private onTrack(event: RTCTrackEvent) {
        event.receiver.jitterBufferTarget = 0
        if ("playoutDelayHint" in event.receiver) {
            event.receiver.playoutDelayHint = 0
        }
        const track = event.track

        this.logger?.debug(`received track of kind: ${track.kind}`)

        if (track.kind == "video") {
            track.contentHint = "motion"

            this.videoStream = track
        } else if (track.kind == "audio") {
            this.audioStream = track
        }
    }

    // Video
    private videoStream: MediaStreamTrack | null = null

    async connectVideoPipeline(pipeline: Pipeline): Promise<Pipe> {
        if (!this.videoStream || !this.connectData) {
            throw "the stream must be connected!"
        }

        const inputType = pipelineInputType(pipeline)

        if (inputType == "videotrack") {
            const trackPipeline = await buildPipeline(pipeline, this.logger) as TrackVideoRenderer

            trackPipeline.setTrack(this.videoStream)
            return trackPipeline
        } else {
            throw "unimplemented"
        }
    }

    // Audio
    private audioStream: MediaStreamTrack | null = null

    async connectAudioPipeline(pipeline: Pipeline): Promise<Pipe> {
        if (!this.audioStream || !this.connectData) {
            throw "the stream must be connected!"
        }

        const inputType = pipelineInputType(pipeline)

        if (inputType == "audiotrack") {
            const trackPipeline = await buildPipeline(pipeline, this.logger) as TrackAudioPlayer

            trackPipeline.setTrack(this.audioStream)
            return trackPipeline
        } else {
            throw "unimplemented"
        }
    }

    // Microphone
    private microphoneTransceiver: RTCRtpTransceiver | null = null

    async connectMicrophonePipeline(pipeline: Pipeline): Promise<Pipe | null> {
        if (!this.connectData) {
            throw "the stream must be connected!"
        }
        if (!this.microphoneTransceiver) {
            return null
        }

        const outputType = pipelineOutputType(pipeline)

        if (outputType == "audiotrack") {
            pipeline.output = RtpTrackSenderPipe

            const startPipe = await buildPipeline(pipeline, this.logger)
            if (!startPipe) {
                this.logger?.debug("Failed to build microphone pipeline")
                return null
            }

            const rtpSenderPipe = getRootPipe(startPipe) as RtpTrackSenderPipe
            rtpSenderPipe.setRtpSender(this.microphoneTransceiver.sender)

            this.logger?.debug(`Successfully build microphone pipeline: ${pipelineToString(pipeline)}`)
            return startPipe
        } else {
            throw "unimplemented"
        }
    }

    async close(): Promise<void> {
        this.iceQueue.close()
        this.controlStream.close()
        this.peer.close()
        this.resetStats()

        // Delete our current session on the server
        const location = this.location
        this.location = null
        if (location) {
            try {
                await fetchApi(this.api, location, "DELETE", {
                    keepalive: true,
                    noUrlModify: true,
                    response: "ignore",
                }, 3000)
            } catch {
                this.logger?.debug("Failed to delete WebRTC session")
            }
        }
    }

    private async findOutCodec(): Promise<keyof VideoFormats> {
        // Use a separate collector so startup never seeds the overlay.
        const stats = new WebRTCStats()
        for (let attempt = 0; attempt < 10; attempt++) {
            if (this.peer.connectionState !== "connected") break
            const codec = rendererCodec(stats.sample(await this.peer.getStats()).codec)
            if (codec) return codec
            await wait(100)
        }
        this.logger?.debug("No negotiated codec reported, assuming H264 for the renderer")
        return "h264"
    }

    private stats = new WebRTCStats()
    private readonly hostStats = new HostStats()

    resetStats(): void {
        // An in-flight report must not seed a new sampling interval.
        this.stats = new WebRTCStats()
        this.hostStats.reset()
        this.controlStream.resetPointerStats()
    }

    async getStats(): Promise<Record<string, StatValue>> {
        const stats = this.stats
        const host = this.hostStats.sample(this.peer)
        return { ...host, ...this.controlStream.samplePointerStats(), ...stats.sample(await this.peer.getStats()) }
    }
}

class WebRtcControlStream implements IControlStream {

    private logger?: Logger

    private config: ControlPacketConfig | null = null

    private channel: RTCDataChannel | null = null
    private mouseAbsolute: RTCDataChannel
    private mouse: RTCDataChannel
    private keysCompact: RTCDataChannel
    private keys: RTCDataChannel
    private touch: RTCDataChannel
    private controller: RTCDataChannel

    private closed = false
    private frame: number | null = null
    private readonly pointer = new WebRtcPointer(packet => {
        switch (packet.kind) {
            case "relative":
                return this.trySendOn(this.mouse, new ControlPacket.MouseMoveRelative({
                    deltaX: packet.dx, deltaY: packet.dy
                }))
            case "absolute":
                return this.trySendOn(this.mouseAbsolute, new ControlPacket.MouseMoveAbsolute({
                    ...packet.position, unused: 0
                }))
            case "horizontal":
                return this.trySendOn(this.mouseAbsolute, new ControlPacket.MouseHorizontalScroll({
                    scrollAmount: packet.amount
                }))
            case "vertical":
                return this.trySendOn(this.mouseAbsolute, new ControlPacket.MouseScroll({
                    scrollAmount1: packet.amount, scrollAmount2: packet.amount, zero: 0
                }))
        }
    })
    private readonly pointerWritable = () => this.pointer.writable()

    private remoteKeyStates: Set<number> = new Set()
    private currentPressedKeys: Set<number> = new Set()
    private keyStatesSequenceNumber = 0

    private controllerStates: Array<boolean> = []

    // Buffering
    private packetBuffer: Array<ControlPacket> = []

    constructor(peer: RTCPeerConnection, logger?: Logger) {
        this.logger = logger

        for (let i = 0; i < 16; i++) {
            this.controllerStates.push(false)
        }

        this.mouseAbsolute = peer.createDataChannel("moonlight.control.mouseAbsolute", {
            ordered: false,
            maxRetransmits: 0,
        })
        this.mouseAbsolute.bufferedAmountLowThreshold = this.maxBufferedAmount(this.mouseAbsolute)

        this.mouse = peer.createDataChannel("moonlight.control.mouse", {
            ordered: false,
            maxPacketLifeTime: 30,
        })
        this.mouse.bufferedAmountLowThreshold = this.maxBufferedAmount(this.mouse)
        for (const channel of [this.mouse, this.mouseAbsolute]) {
            channel.addEventListener("open", this.pointerWritable)
            channel.addEventListener("bufferedamountlow", this.pointerWritable)
        }

        this.keysCompact = peer.createDataChannel("moonlight.control.keysCompact", {
            ordered: false,
            maxRetransmits: 0,
        })
        this.keysCompact.bufferedAmountLowThreshold = this.maxBufferedAmount(this.keysCompact)

        this.keys = peer.createDataChannel("moonlight.control.keys")
        this.keys.bufferedAmountLowThreshold = this.maxBufferedAmount(this.keys)

        this.touch = peer.createDataChannel("moonlight.control.touch")
        this.touch.bufferedAmountLowThreshold = this.maxBufferedAmount(this.touch)

        this.controller = peer.createDataChannel("moonlight.control.controller", {
            ordered: false,
            maxRetransmits: 0,
        })
        this.controller.bufferedAmountLowThreshold = this.maxBufferedAmount(this.controller)

        // Hook into frame loop for sending packets
        this.sendBatchedInputs()
    }

    private maxBufferedAmount(channel: RTCDataChannel): number {
        switch (channel) {
            case this.mouseAbsolute:
            case this.mouse:
            case this.keysCompact:
            case this.keys:
                return 512
            case this.controller:
                return 4 * 512
            case this.touch:
                return 16 * 1024
            case this.channel:
                return 16 * 1024
            default:
                throw "tried to get the max buffered amount of an unknown data channel"
        }
    }

    setChannel(channel: RTCDataChannel | null, config?: ControlPacketConfig): void {
        if (this.closed && channel) return
        if (channel && config) {
            this.channel = channel

            this.config = config

            this.channel.binaryType = "arraybuffer"

            this.channel.addEventListener("open", this.boundTrySendBufferedPackets)
            this.channel.addEventListener("bufferedamountlow", this.boundTrySendBufferedPackets)
            this.channel.addEventListener("message", this.boundMessage)

            this.channel.bufferedAmountLowThreshold = this.maxBufferedAmount(this.channel)

            this.trySendBufferedPackets()
            this.pointer.writable()
        } else {
            this.channel?.removeEventListener("open", this.boundTrySendBufferedPackets)
            this.channel?.removeEventListener("bufferedamountlow", this.boundTrySendBufferedPackets)
            this.channel?.removeEventListener("message", this.boundMessage)

            this.channel = null
            this.config = null
        }
    }

    samplePointerStats() {
        return this.pointer.sampleStats()
    }

    resetPointerStats() {
        this.pointer.resetStats()
    }

    setPointerInterval(ms: number) {
        this.pointer.setInterval(ms)
    }

    resetPointer() {
        this.pointer.reset()
    }

    close() {
        if (this.closed) return
        this.closed = true
        this.pointer.close()
        if (this.frame !== null) globalObject().cancelAnimationFrame(this.frame)
        this.frame = null
        for (const channel of [this.mouse, this.mouseAbsolute]) {
            channel.removeEventListener("open", this.pointerWritable)
            channel.removeEventListener("bufferedamountlow", this.pointerWritable)
        }
        this.setChannel(null)
        this.packetBuffer.length = 0
        this.onreceive = null
    }

    onreceive: ((packet: ControlPacket) => void) | null = null

    private boundMessage = this.onMessage.bind(this)
    private onMessage(event: MessageEvent) {
        if (this.closed) return
        if (!this.config) {
            throw "packet config not configured, but a packet was received"
        }

        const packet = controlPacketDeserialize(this.config, PacketDirection.ClientBound, event.data)

        if (packet && this.onreceive) {
            this.onreceive(packet)
        }
    }

    send(input: ClientInputEvent): void {
        if (this.closed) return
        const LI_ROT_UNKNOWN = 65535
        const LI_TILT_UNKNOWN = 255
        const MC_HEADER_B = 0x001A
        const MC_MID_B = 0x0014
        const MC_TAIL_A = 0x009C
        const MC_TAIL_B = 0x0055

        let controllerNumber
        switch (input.tag) {
            case ClientInputEvent_Tags.MouseMoveAbsolute:
                this.pointer.position(input.inner)
                break
            case ClientInputEvent_Tags.MouseMoveRelative:
                this.pointer.move(input.inner.deltaX, input.inner.deltaY)
                break
            case ClientInputEvent_Tags.MouseScrollVertical:
                this.pointer.scroll("vertical", input.inner.scrollY)
                break
            case ClientInputEvent_Tags.MouseScrollHorizontal:
                this.pointer.scroll("horizontal", input.inner.scrollX)
                break
            case ClientInputEvent_Tags.MouseButton:
                this.pointer.beforeButton()
                let keyCode = null
                switch (input.inner.button) {
                    case MouseButton.Left:
                        keyCode = StreamKeys.VK_LBUTTON
                        break
                    case MouseButton.Middle:
                        keyCode = StreamKeys.VK_MBUTTON
                        break
                    case MouseButton.Right:
                        keyCode = StreamKeys.VK_RBUTTON
                        break
                    case MouseButton.X1:
                        keyCode = StreamKeys.VK_XBUTTON1
                        break
                    case MouseButton.X2:
                        keyCode = StreamKeys.VK_XBUTTON2
                        break
                }

                if (keyCode) {
                    if (input.inner.action == MouseButtonAction.Press) {
                        this.currentPressedKeys.add(keyCode)
                    } else {
                        this.currentPressedKeys.delete(keyCode)
                    }
                }

                this.sendKeysCompact()
                break
            case ClientInputEvent_Tags.Keyboard:
                if (input.inner.action == KeyAction.Down) {
                    this.currentPressedKeys.add(input.inner.keyCode)
                } else {
                    this.currentPressedKeys.delete(input.inner.keyCode)
                }

                this.sendKeysCompact()
                break
            case ClientInputEvent_Tags.ControllerConnect:
                controllerNumber = input.inner.controllerNumber % 16

                this.controllerStates[controllerNumber] = true

                this.sendRaw(new ControlPacket.ControllerArrival({
                    controllerNumber,
                    ty: input.inner.ty,
                    supportedButtons: input.inner.supportedButtons,
                    capabilities: input.inner.capabilities,
                }))
                break
            case ClientInputEvent_Tags.ControllerState:
                controllerNumber = input.inner.controllerNumber % 16

                const controllerBitflags = createControllerPacketBitflags(input.inner.pressedButtons)

                if (this.controllerStates[controllerNumber]) {
                    this.trySendOn(this.controller, new ControlPacket.ControllerState({
                        headerB: MC_HEADER_B,
                        controllerNumber,
                        activeGamepadMask: this.getControllerMask(),
                        midB: MC_MID_B,
                        buttonFlags: controllerBitflags & 0xFFFF,
                        leftTrigger: Math.min(Math.max(input.inner.leftTrigger, 0), 1) * U8_MAX,
                        rightTrigger: Math.min(Math.max(input.inner.rightTrigger, 0), 1) * U8_MAX,
                        leftStickX: Math.min(Math.max(input.inner.leftStickX, -1), 1) * I16_MAX,
                        leftStickY: Math.min(Math.max(input.inner.leftStickY, -1), 1) * I16_MAX,
                        rightStickX: Math.min(Math.max(input.inner.rightStickX, -1), 1) * I16_MAX,
                        rightStickY: Math.min(Math.max(input.inner.rightStickY, -1), 1) * I16_MAX,
                        tailA: MC_TAIL_A,
                        buttonFlags2: (controllerBitflags >> 16) & 0xFFFF,
                        tailB: MC_TAIL_B,
                    }))
                } else {
                    console.debug("cannot send state for controller that wasn't added")
                }
                break
            case ClientInputEvent_Tags.ControllerDisconnect:
                controllerNumber = input.inner.controllerNumber % 16

                this.controllerStates[controllerNumber] = false

                this.sendRaw(new ControlPacket.ControllerState({
                    controllerNumber,
                    activeGamepadMask: this.getControllerMask(),
                    buttonFlags: 0,
                    buttonFlags2: 0,
                    headerB: 0,
                    leftStickX: 0,
                    leftStickY: 0,
                    leftTrigger: 0,
                    midB: 0,
                    rightStickX: 0,
                    rightStickY: 0,
                    rightTrigger: 0,
                    tailA: 0,
                    tailB: 0,
                }))
                break
            case ClientInputEvent_Tags.Touch:
                this.trySendOn(this.touch, new ControlPacket.Touch({
                    eventType: input.inner.eventType,
                    reserved: 0,
                    pointerId: input.inner.pointerId,
                    x: input.inner.x,
                    y: input.inner.y,
                    rotation: input.inner.rotation ?? LI_ROT_UNKNOWN,
                    contactAreaMajor: input.inner.contactAreaMajor,
                    contactAreaMinor: input.inner.contactAreaMinor,
                    pressureOrDistance: input.inner.pressureOrDistance,
                }))
                break
            case ClientInputEvent_Tags.Pen:
                this.sendRaw(new ControlPacket.Pen({
                    eventType: input.inner.eventType,
                    toolType: input.inner.toolType,
                    buttons: input.inner.buttons,
                    zero: 0,
                    x: input.inner.x,
                    y: input.inner.y,
                    pressureOrDistance: input.inner.pressureOrDistance,
                    rotation: input.inner.rotation ?? LI_ROT_UNKNOWN,
                    tilt: input.inner.tilt ?? LI_TILT_UNKNOWN,
                    zero2: 0,
                    contactAreaMajor: input.inner.contactAreaMajor,
                    contactAreaMinor: input.inner.contactAreaMinor,
                }))
                break
            default:
                throw "tried to send an unknown input to the server"
        }
    }

    sendRaw(packet: ControlPacket): void {
        if (this.closed) return
        this.packetBuffer.push(packet)

        this.trySendBufferedPackets()
    }

    private boundTrySendBufferedPackets = this.trySendBufferedPackets.bind(this)
    private trySendBufferedPackets() {
        if (!this.channel) {
            return
        }

        if (this.channel.readyState != "open") {
            return
        }

        // Try to send packets
        for (const packet of this.packetBuffer.splice(0)) {
            this.trySendOn(this.channel, packet)
        }
    }

    private boundSendBatchedInputs = this.sendBatchedInputs.bind(this)
    private sendBatchedInputs() {
        if (this.closed) return
        if (this.channel?.readyState == "closed") {
            this.close()
            return
        }
        this.frame = globalObject().requestAnimationFrame(this.boundSendBatchedInputs)
        this.pointer.frame()
        this.sendKeysCompact()
    }

    private sendKeysCompact() {
        // Get key modifiers for sending reliable keys as fallback
        let modifiers = { alt: false, ctrl: false, meta: false, shift: false }
        if (this.currentPressedKeys.has(StreamKeys.VK_SHIFT) || this.currentPressedKeys.has(StreamKeys.VK_LSHIFT) || this.currentPressedKeys.has(StreamKeys.VK_RSHIFT)) {
            modifiers.shift = true
        }
        if (this.currentPressedKeys.has(StreamKeys.VK_LWIN) || this.currentPressedKeys.has(StreamKeys.VK_RWIN)) {
            modifiers.meta = true
        }
        if (this.currentPressedKeys.has(StreamKeys.VK_CONTROL) || this.currentPressedKeys.has(StreamKeys.VK_LCONTROL) || this.currentPressedKeys.has(StreamKeys.VK_RCONTROL)) {
            modifiers.ctrl = true
        }
        if (this.currentPressedKeys.has(StreamKeys.VK_MENU) || this.currentPressedKeys.has(StreamKeys.VK_LMENU) || this.currentPressedKeys.has(StreamKeys.VK_RMENU)) {
            modifiers.alt = true
        }

        let keyStates = keyStatesEmpty()

        // Go through pressed keys
        for (const key of this.currentPressedKeys) {
            if (keyStatesCanStore(keyStates, key)) {
                keyStates = keyStatesSetPressed(keyStates, key, KeyAction.Down)
            } else {
                // only send reliable key press if the host doesn't know about it
                if (this.remoteKeyStates.has(key)) {
                    continue
                }

                this.trySendOn(this.keys, new ControlPacket.Keyboard({
                    action: KeyAction.Down,
                    flags: { sunshineNonNormalized: false },
                    keyCode: key,
                    modifiers,
                    zero: 0,
                }))

                this.remoteKeyStates.add(key)
            }
        }

        // Make a copy to not delete while iterating
        const remoteKeyStates = [...this.remoteKeyStates]

        for (const key of remoteKeyStates) {
            if (!this.currentPressedKeys.has(key) && !keyStatesCanStore(keyStates, key)) {
                this.trySendOn(this.keys, new ControlPacket.Keyboard({
                    action: KeyAction.Up,
                    flags: { sunshineNonNormalized: false },
                    keyCode: key,
                    modifiers,
                    zero: 0,
                }))

                this.remoteKeyStates.delete(key)
            }
        }

        // Send key states
        this.trySendOn(this.keysCompact, new ControlPacket.WebState({
            sequenceNumber: this.keyStatesSequenceNumber,
            keys: keyStates
        }))

        if (this.keyStatesSequenceNumber >= U16_MAX - 1) {
            this.keyStatesSequenceNumber = 0
        }
        this.keyStatesSequenceNumber += 1
    }

    private getControllerMask(): ActiveGamepads {
        const gamepads: Record<string, boolean> = {}

        for (let i = 0; i < 16; i++) {
            gamepads[`gamepad${i + 1}`] = this.controllerStates[i]
        }

        return gamepads as ActiveGamepads
    }

    private trySendOn(channel: RTCDataChannel, packet: ControlPacket): boolean {
        if (!this.config || channel.readyState !== "open") return false
        if (channel.bufferedAmount > this.maxBufferedAmount(channel)) return false

        const buffer = controlPacketSerialize(this.config, packet)
        if (!buffer) return false
        try {
            channel.send(buffer)
            return true
        } catch {
            // A channel may close or run out of buffer space between the check and send.
            return false
        }
    }
}
