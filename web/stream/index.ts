import { Api, apiWebRTCConfiguration, apiWebRTCOffer } from "../api"
import { Component } from "../component/index"
import { Settings, TransportType } from "../component/settings_menu"
import { ControlPacket, ControlPacket_Tags, TerminationReason_Tags, VideoFormats } from "../uniffi/moonlight_common_bindings"
import { AudioPlayer, AudioPlayerSetup } from "./audio/index"
import { defaultStreamInputConfig, StreamInput } from "./input"
import { Logger, LogMessageInfo } from "./log"
import { gatherPipeInfo, Pipe, Pipeline, pipelineToString, pipeName } from "./pipeline/index"
import { StreamStats } from "./stats"
import { Transport, TransportAudioType, TransportConnectData, TransportOptions, TransportShutdown, TransportVideoType } from "./transport/index"
import { WebSocketTransport } from "./transport/web_socket"
import { WebRTCTransport } from "./transport/webrtc"
import { allVideoCodecs, andVideoCodecs, emptyVideoCodecs, hasAnyCodec } from "./video"
import { VideoRenderer, VideoRendererSetup } from "./video/index"
import { querySupportedDataVideoCodecs, selectVideoPipeline, VideoPipelineOptions } from "./video/pipeline"
import { StreamPermissions } from "../api_bindings"
import { selectAudioPipeline } from "./audio/pipeline"
import { MicrophonePipe } from "./audio/microphone_pipe"
import { showNotification } from "../component/notification"

export type ExecutionEnvironment = {
    main: boolean
    worker: boolean
}

export type StreamCapabilities = {
    touch: boolean
}

export type InfoEvent = CustomEvent<
    { type: "app", appName: string } |
    { type: "connectionComplete", capabilities: StreamCapabilities } |
    { type: "videoReady" } |
    { type: "streamEnded", graceful: boolean, message: string | null } |
    { type: "addDebugLine", line: string, additional?: LogMessageInfo }
>
export type InfoEventListener = (event: InfoEvent) => void

export function getStreamerSize(settings: Settings, viewerScreenSize: [number, number]): [number, number] {
    let width, height
    if (settings.videoSize == "720p") {
        width = 1280
        height = 720
    } else if (settings.videoSize == "1080p") {
        width = 1920
        height = 1080
    } else if (settings.videoSize == "1440p") {
        width = 2560
        height = 1440
    } else if (settings.videoSize == "4k") {
        width = 3840
        height = 2160
    } else if (settings.videoSize == "custom") {
        width = settings.videoSizeCustom.width
        height = settings.videoSizeCustom.height
    } else { // native
        width = viewerScreenSize[0]
        height = viewerScreenSize[1]
    }
    return [width, height]
}

function getVideoCodecHint(settings: Settings): VideoFormats {
    let videoCodecHint = emptyVideoCodecs()
    if (settings.videoCodec == "h264") {
        videoCodecHint.h264 = true
        videoCodecHint.h264High8444 = true
    } else if (settings.videoCodec == "h265") {
        videoCodecHint.h265 = true
        videoCodecHint.h265Main10 = true
        videoCodecHint.h265Rext8444 = true
        videoCodecHint.h265Rext10444 = true
    } else if (settings.videoCodec == "av1") {
        videoCodecHint.av1Main8 = true
        videoCodecHint.av1Main10 = true
        videoCodecHint.av1High8444 = true
        videoCodecHint.av1High10444 = true
    } else if (settings.videoCodec == "auto") {
        videoCodecHint = allVideoCodecs()
    }

    if (isFirefox()) {
        videoCodecHint.av1Main8 = false
        videoCodecHint.av1Main10 = false
    }

    return videoCodecHint
}

function isFirefox(): boolean {
    return navigator.userAgent.includes("Firefox/")
}

const WEBRTC_CONNECT_TIMEOUT_MS = 15000
const WEBSOCKET_STARTUP_TIMEOUT_MS = 30000

async function waitForConnection(
    connected: Promise<TransportConnectData>,
    closed: Promise<TransportShutdown>,
    timeoutMs: number,
): Promise<TransportConnectData | TransportShutdown> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<TransportShutdown>(resolve => {
        timer = setTimeout(() => resolve("failednoconnect"), timeoutMs)
    })
    try {
        return await Promise.race([closed, connected, timeout])
    } finally {
        clearTimeout(timer)
    }
}

export class Stream implements Component {
    private logger: Logger = new Logger()

    private api: Api

    private hostId: number
    private appId: number

    private permissions: StreamPermissions
    private settings: Settings

    private divElement = document.createElement("div")
    private eventTarget = new EventTarget()

    private transportOverride: TransportType | null = null
    private stopped = false
    private cancelConnection: (() => void) | null = null

    private videoRenderer: VideoRenderer | null = null
    private audioPlayer: AudioPlayer | null = null
    private microphoneListener: Pipe | null = null

    private input: StreamInput
    private stats: StreamStats

    private streamerSize: [number, number]

    constructor(api: Api, hostId: number, appId: number, settings: Settings, viewerScreenSize: [number, number], permissions: StreamPermissions) {
        this.logger.addInfoListener((info, type) => {
            this.debugLog(info, { type: type ?? undefined })
        })

        this.api = api

        this.hostId = hostId
        this.appId = appId

        this.permissions = permissions
        this.settings = settings

        this.streamerSize = getStreamerSize(settings, viewerScreenSize)

        // Stream Input
        const streamInputConfig = defaultStreamInputConfig()
        Object.assign(streamInputConfig, {
            mouseMode: this.settings.mouseMode,
            mouseScrollMode: this.settings.mouseScrollMode,
            touchMode: this.settings.touchMode,
            localCursorSensitivity: this.settings.localCursorSensitivity,
            controllerConfig: this.settings.controllerConfig
        })
        this.input = new StreamInput(streamInputConfig)

        // Stream Stats
        this.stats = new StreamStats()

        this.startConnection()
    }

    private debugLog(message: string, additional?: LogMessageInfo) {
        for (const line of message.split("\n")) {
            const event: InfoEvent = new CustomEvent("stream-info", {
                detail: { type: "addDebugLine", line, additional }
            })

            this.eventTarget.dispatchEvent(event)
        }
    }

    async startConnection() {
        this.debugLog(`Permissions: ${JSON.stringify(this.permissions)}`)

        const desiredTransport = this.transportOverride ?? this.settings.dataTransport
        this.debugLog(`Using transport: ${desiredTransport}`)

        let shutdownReason: TransportShutdown | null = null
        if (desiredTransport == "auto") {
            shutdownReason = await this.tryWebRTCTransport()

            if (!this.stopped && shutdownReason == "failednoconnect") {
                this.debugLog("Failed to establish WebRTC connection. Falling back to Web Socket transport.", { type: "ifErrorDescription" })
                shutdownReason = await this.tryWebSocketTransport()
            }
        } else if (desiredTransport == "webrtc") {
            shutdownReason = await this.tryWebRTCTransport()
        } else if (desiredTransport == "websocket") {
            shutdownReason = await this.tryWebSocketTransport()
        }

        this.cancelConnection = null
        this.stats.setTransport(null)
        if (this.stopped || shutdownReason == "disconnect") {
            return
        }
        // Signal the viewer as well as the log so a network failure releases
        // pointer lock even when no termination packet arrived from the host.
        const message = shutdownReason === "failed"
            ? "The stream connection was lost"
            : "Tried all configured transport options but no connection was possible"
        const event: InfoEvent = new CustomEvent("stream-info", {
            detail: { type: "streamEnded", graceful: false, message }
        })
        this.eventTarget.dispatchEvent(event)
    }

    private transport: Transport | null = null

    private watchTransport(transport: Transport) {
        transport.controlStream.onreceive = this.boundReceivePacket
        const onConnect = new Promise<TransportConnectData>(resolve => {
            transport.onconnect = resolve
        })
        const onClose = new Promise<TransportShutdown>(resolve => {
            transport.onclose = resolve
            // Closing a local RTCPeerConnection need not fire a state change.
            this.cancelConnection = () => resolve("disconnect")
        })
        return { onConnect, onClose }
    }

    private setTransport(transport: Transport) {
        if (this.transport) {
            this.debugLog("Closing old transport")
            void this.closeTransport()
        }
        this.debugLog("Setting new transport")

        this.transport = transport

        this.input.setControlStream(this.transport.controlStream)
        this.stats.setTransport(this.transport)
    }

    private async createTransportOptions(): Promise<TransportOptions | null> {
        const codecHint = getVideoCodecHint(this.settings)

        const dataCodecs = await this.queryDataVideoCodecs()

        if (!hasAnyCodec(codecHint)) {
            this.debugLog("Couldn't find any supported video format. Change the codec option to H264 in the settings if you're unsure which codecs are supported.", { type: "fatalDescription" })
            return null
        }

        return {
            hostId: this.hostId,
            appId: this.appId,
            width: this.streamerSize[0],
            height: this.streamerSize[1],
            fps: this.settings.fps,
            bitrate: this.settings.bitrate,
            hdr: this.settings.hdr,
            localAudioPlayMode: this.settings.playAudioLocal,
            microphone: this.settings.microphone,
            supportedCodecs: dataCodecs,
            preferredCodecs: codecHint,
        }
    }

    private async tryWebRTCTransport(): Promise<TransportShutdown> {
        if (!this.permissions.allow_transport_webrtc) {
            this.debugLog("Not trying WebRTC transport because permissions disallow it")
            return "failednoconnect"
        }

        this.debugLog("Trying WebRTC transport")

        const options = await this.createTransportOptions()
        if (this.stopped) return "disconnect"
        if (!options) return "failednoconnect"

        let transport: WebRTCTransport
        try {
            const config = await apiWebRTCConfiguration(this.api)
            if (this.stopped) return "disconnect"
            transport = new WebRTCTransport(this.api, config, this.logger)
        } catch {
            this.debugLog("Failed to initialize WebRTC", { type: "ifErrorDescription" })
            return "failednoconnect"
        }
        const { onConnect, onClose } = this.watchTransport(transport)

        try {
            // Create offer
            const offer = await transport.createOffer(options)
            if (this.stopped) {
                await transport.close()
                return "disconnect"
            }

            // Send Request
            this.debugLog("Sending Offer and waiting for Answer")
            const answer = await apiWebRTCOffer(this.api, offer)
            this.debugLog("Got Response")

            // Apply answer
            await transport.setAnswer(answer)
        } catch {
            this.debugLog("Failed to negotiate WebRTC", { type: "ifErrorDescription" })

            await transport.close()
            return "failednoconnect"
        }

        if (this.stopped) {
            await transport.close()
            return "disconnect"
        }
        this.setTransport(transport)

        // Wait for negotiation, but don't let a stuck ICE check block fallback forever.
        const connectData = await waitForConnection(onConnect, onClose, WEBRTC_CONNECT_TIMEOUT_MS)
        if (this.stopped) return "disconnect"
        if (typeof connectData == "string") {
            this.debugLog(`webrtc connection failed: ${connectData}`)
            await this.closeTransport()
            // connection failed
            return connectData
        }

        return this.runConnected(transport, connectData, onClose)
    }
    private async tryWebSocketTransport(): Promise<TransportShutdown | null> {
        if (!this.permissions.allow_transport_websockets) {
            this.debugLog("Not trying WebSocket transport because permissions disallow it")
            return null
        }

        this.debugLog("Trying Web Socket transport")

        const options = await this.createTransportOptions()
        if (this.stopped) return "disconnect"
        if (!options) {
            return null
        }

        let transport: WebSocketTransport
        try {
            transport = new WebSocketTransport(this.api, this.logger)
        } catch {
            this.debugLog("Failed to initialize WebSocket", { type: "ifErrorDescription" })
            return "failednoconnect"
        }

        const { onConnect, onClose } = this.watchTransport(transport)

        let connectData: TransportConnectData | TransportShutdown
        try {
            // Bound both the browser handshake and the host's stream response.
            const started = transport.startStream(options).then(() => onConnect)
            connectData = await waitForConnection(started, onClose, WEBSOCKET_STARTUP_TIMEOUT_MS)
        } catch {
            this.debugLog("Failed to open WebSocket", { type: "ifErrorDescription" })
            connectData = "failednoconnect"
        }

        if (this.stopped) connectData = "disconnect"
        if (typeof connectData == "string") {
            this.debugLog(`web socket connection failed: ${connectData}`)
            await transport.close()
            // connection failed
            return connectData
        }

        this.setTransport(transport)
        return this.runConnected(transport, connectData, onClose)
    }

    private async runConnected(transport: Transport, connectData: TransportConnectData, onClose: Promise<TransportShutdown>): Promise<TransportShutdown> {
        try {
            // A peer can disconnect while a decoder or worker is still starting.
            const reason = await Promise.race([onClose, this.onConnect(connectData)])
            return reason ?? await onClose
        } catch {
            this.debugLog("Failed to initialize stream playback", { type: "fatalDescription" })
            return "failed"
        } finally {
            if (this.transport === transport) await this.closeTransport()
        }
    }

    private async onConnect(connectData: TransportConnectData) {
        this.logger.debug("connected successfully, creating video and audio pipelines")

        // Dispatch app event
        let event: InfoEvent = new CustomEvent("stream-info", {
            detail: {
                type: "app", appName: connectData.appName
            }
        })
        this.eventTarget.dispatchEvent(event)

        // Set input
        this.input.onStreamStart(connectData.capabilities, [connectData.videoSetup.width, connectData.videoSetup.height])

        if (this.settings.microphone && !connectData.microphoneType) {
            const micUnsupportedMessage = "Microphone is not supported by the host or the data transport option"
            this.logger.debug(micUnsupportedMessage)
            showNotification(micUnsupportedMessage)
        }

        // Create pipelines
        await this.createPipelines(connectData)
        if (!this.transport) return

        event = new CustomEvent("stream-info", {
            detail: {
                type: "connectionComplete", capabilities: {
                    // TODO
                    touch: true
                }
            }
        })
        this.eventTarget.dispatchEvent(event)
    }

    private async createPipelines(connectData: TransportConnectData): Promise<void> {
        // Print supported pipes
        const pipesInfo = await gatherPipeInfo()
        if (!this.transport) return

        this.logger.debug(`Supported Pipes: {`)
        let isFirst = true
        for (const [pipe, info] of pipesInfo) {
            this.logger.debug(`${isFirst ? "" : ","}"${pipeName(pipe)}": ${JSON.stringify(info)}`)
            isFirst = false
        }
        this.logger.debug(`}`)

        const codecSupport = emptyVideoCodecs()
        codecSupport[connectData.videoSetup.codec] = true

        // Create pipelines
        const [gotVideoRenderer, _gotAudioPlayer, _gotMicrophone] = await Promise.all([
            this.createVideoRenderer(connectData.videoType, connectData.videoSetup),
            this.createAudioPlayer(connectData.audioType, connectData.audioSetup),
            this.configureMicrophone(connectData.microphoneType),
        ])
        if (!this.transport) return

        const videoPipelineName = `${connectData.videoType} (transport) -> ${this.videoRenderer?.implementationName} (renderer)`
        this.debugLog(`Using video pipeline: ${videoPipelineName}`)

        const audioPipelineName = `${connectData.audioType} (transport) -> ${this.audioPlayer?.implementationName} (player)`
        this.debugLog(`Using audio pipeline: ${audioPipelineName}`)

        if (!gotVideoRenderer) {
            this.logger.debug("Failed to start stream because no compatible video renderer was found", { type: "fatalDescription" })
            // TODO: make this error cleaner
            throw "error"
        }

        this.stats.setVideoPipeline(videoPipelineName, this.videoRenderer)
        this.stats.setAudioPipeline(audioPipelineName, this.audioPlayer)
    }

    private async queryDataVideoCodecs(): Promise<VideoFormats> {
        const codecHint = getVideoCodecHint(this.settings)

        const videoSettings: VideoPipelineOptions = {
            supportedVideoCodecs: codecHint,
            canvasRenderer: this.settings.canvasRenderer,
            forceVideoElementRenderer: this.settings.forceVideoElementRenderer,
            canvasVsync: this.settings.canvasVsync
        }

        const codecs = await querySupportedDataVideoCodecs(videoSettings, this.logger)
        if (!codecs) {
            this.logger.debug("failed to query video pipelines for information! Disabling high codecs. This could lead to no video being visible!")
            const baseCodecs = {
                h264: true,
                h264High8444: true,
                h265: true,
                h265Main10: true,
                h265Rext8444: true,
                h265Rext10444: true,
                av1Main8: true,
                av1Main10: true,
                av1High8444: true,
                av1High10444: true
            }

            videoSettings.supportedVideoCodecs = andVideoCodecs(codecHint, baseCodecs)
        }

        return codecs
    }
    private async createVideoRenderer(videoType: TransportVideoType, videoSetup: VideoRendererSetup): Promise<boolean> {
        const transport = this.transport
        if (!transport) return false

        const supportedVideoCodecs = emptyVideoCodecs()
        supportedVideoCodecs[videoSetup.codec] = true

        const videoSettings: VideoPipelineOptions = {
            supportedVideoCodecs,
            canvasRenderer: this.settings.canvasRenderer,
            forceVideoElementRenderer: this.settings.forceVideoElementRenderer,
            canvasVsync: this.settings.canvasVsync
        }

        const pipeline = await selectVideoPipeline(videoType, videoSettings, this.logger)
        if (!pipeline || transport !== this.transport) {
            return false
        }
        this.logger.debug(`Trying to build video pipeline ${pipelineToString(pipeline)}`)

        const renderer = await transport.connectVideoPipeline(pipeline) as VideoRenderer
        if (transport !== this.transport) {
            this.cleanupPipe(renderer)
            return false
        }

        this.videoRenderer = renderer
        renderer.mount(this.divElement)
        await renderer.setup(videoSetup)

        return true
    }
    private async createAudioPlayer(audioType: TransportAudioType, audioSetup: AudioPlayerSetup): Promise<boolean> {
        const transport = this.transport
        if (!transport) return false

        const pipeline = await selectAudioPipeline(audioType, {}, this.logger)
        if (!pipeline || transport !== this.transport) {
            return false
        }
        this.logger.debug(`Trying to build audio pipeline ${pipelineToString(pipeline)}`)

        const player = await transport.connectAudioPipeline(pipeline) as AudioPlayer
        if (transport !== this.transport) {
            this.cleanupPipe(player)
            return false
        }

        this.audioPlayer = player
        player.mount(this.divElement)
        await player.setup(audioSetup)

        return true
    }
    private async configureMicrophone(type: string | null) {
        const transport = this.transport
        if (!this.settings.microphone || !type || !transport) return

        // TODO: make this more dynamic
        let pipeline: Pipeline | null = null
        if (type == "audiotrack") {
            pipeline = { pipes: [MicrophonePipe] }
        }
        if (!pipeline) {
            this.debugLog("Failed to setup microphone because no pipeline exists")
            return
        }

        const listener = await transport.connectMicrophonePipeline(pipeline)
        if (transport !== this.transport) {
            this.cleanupPipe(listener)
            return
        }
        this.microphoneListener = listener
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.divElement)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.divElement)
    }

    getVideoRenderer(): VideoRenderer | null {
        return this.videoRenderer
    }
    getAudioPlayer(): AudioPlayer | null {
        return this.audioPlayer
    }
    getMicrophoneListener(): Pipe | null {
        return this.microphoneListener
    }

    private cleanupPipe(pipe: Pipe | null, mounted = false) {
        if (!pipe) return
        if (mounted && "unmount" in pipe && typeof pipe.unmount === "function") {
            try {
                pipe.unmount(this.divElement)
            } catch {
                this.logger.debug("Stream element already detached")
            }
        }
        if ("cleanup" in pipe && typeof pipe.cleanup === "function") {
            try {
                pipe.cleanup()
            } catch {
                // A failed decoder must not prevent the other resources closing.
                this.logger.debug("Failed to release a stream pipeline")
            }
        }
    }

    private async closeTransport() {
        const transport = this.transport
        this.transport = null
        this.input.setControlStream(null)
        // Stop local capture synchronously, before any network teardown.
        this.cleanupPipe(this.microphoneListener)
        this.microphoneListener = null
        this.cleanupPipe(this.audioPlayer, true)
        this.audioPlayer = null
        this.cleanupPipe(this.videoRenderer, true)
        this.videoRenderer = null
        this.stats.setTransport(null)
        if (transport) {
            transport.controlStream.onreceive = null
            await transport.close()
        }
    }

    async stop(): Promise<boolean> {
        this.stopped = true
        this.cancelConnection?.()
        this.stats.setEnabled(false)
        await this.closeTransport()
        return true
    }

    private boundReceivePacket = this.onReceivePacket.bind(this)
    private async onReceivePacket(packet: ControlPacket) {
        switch (packet.tag) {
            case ControlPacket_Tags.ServerTermination: {
                const reason = packet.inner.reason
                const graceful = reason.tag == TerminationReason_Tags.Long && reason.inner[0] == 0x80030023

                // close the transport
                this.stop()

                let message = null
                if (graceful) {
                    message = "The host ended the stream gracefully."
                } else {
                    message = `The host ended the stream (code 0x${reason.inner[0].toString(16)})`
                }

                const event: InfoEvent = new CustomEvent("stream-info", {
                    detail: { type: "streamEnded", graceful, message }
                })

                this.eventTarget.dispatchEvent(event)
                return
            }
            case ControlPacket_Tags.HdrMode:
                if (this.videoRenderer && this.videoRenderer.setHdrMode) {
                    this.videoRenderer?.setHdrMode(packet.inner.enabled, packet.inner.sunshine)
                }
                break
        }

        this.input.onReceivePacket(packet)
    }

    // -- Class Api
    addInfoListener(listener: InfoEventListener) {
        this.eventTarget.addEventListener("stream-info", listener as EventListenerOrEventListenerObject)
    }
    removeInfoListener(listener: InfoEventListener) {
        this.eventTarget.removeEventListener("stream-info", listener as EventListenerOrEventListenerObject)
    }

    getInput(): StreamInput {
        return this.input
    }
    getStats(): StreamStats {
        return this.stats
    }

    getStreamerSize(): [number, number] {
        return this.streamerSize
    }
}
