import { Api } from "../../api"
import { WebSocketChannel, WebSocketClientboundMessage, WebSocketServerboundMessage } from "../../api_bindings"
import { ControlPacket, ControlPacketConfig, controlPacketDeserialize, controlPacketSerialize, InputBatcher, PacketDirection } from "../../uniffi/moonlight_common_bindings"
import { Logger } from "../log"
import { buildPipeline, Pipe, Pipeline, pipelineInputType, pipelineToString } from "../pipeline"
import { DataPipe } from "../pipeline/pipes"
import { StatValue } from "../stats"
import { createSupportedVideoFormatsBits, getSelectedVideoCodec } from "../video"
import { generateControlPacketConfig, IControlStream, Transport, TransportConnectData, TransportOptions, TransportShutdown } from "./index"
import { WebSocketInput } from "./ws_input"
import { WebSocketStats } from "./ws_stats"

export class WebSocketTransport implements Transport {
    readonly implementationName: string = "web_socket"

    private logger?: Logger

    private ws: WebSocket

    controlStream: WebSocketControlStream
    onconnect: ((connectData: TransportConnectData) => void) | null = null
    onclose: ((shutdown: TransportShutdown) => void) | null = null

    private onOpen: Promise<void>
    private wasConnected: boolean = false

    private readonly stats = new WebSocketStats()

    private connectData: TransportConnectData | null = null

    constructor(api: Api, logger?: Logger) {
        this.logger = logger

        const config = generateControlPacketConfig()
        const wsApiHost = api.host_url.replace(/^http(s)?:/, "ws$1:")
        this.ws = new WebSocket(`${wsApiHost}/host/stream/web_socket`)

        // Configure Web Socket
        this.ws.binaryType = "arraybuffer"

        // Add Event Listeners
        this.onOpen = new Promise(resolve => {
            this.ws.addEventListener("open", () => resolve(), { once: true })
            const stop = () => {
                this.close()
                resolve()
            }
            this.ws.addEventListener("error", stop, { once: true })
            this.ws.addEventListener("close", stop, { once: true })
        })
        this.ws.addEventListener("message", this.onMessage.bind(this))

        // Create control stream
        this.controlStream = new WebSocketControlStream(this.ws, config)
    }

    // -- Web Socket Events
    private sendMessage(message: WebSocketServerboundMessage) {
        this.ws.send(JSON.stringify(message))
    }
    private onMessage(event: MessageEvent) {
        if (this.dispatchedClosed) return
        const data = event.data

        if (typeof data == "string") {
            const message = JSON.parse(data) as WebSocketClientboundMessage

            if ("Response" in message) {
                const response = message.Response
                this.logger?.debug("received stream response")

                this.wasConnected = true

                this.connectData = {
                    videoType: "data",
                    videoSetup: {
                        codec: getSelectedVideoCodec(response.video_codec) ?? "h264",
                        width: this.options?.width ?? 0,
                        height: this.options?.height ?? 0,
                        fps: this.options?.fps ?? 0
                    },
                    audioType: "data",
                    audioSetup: {
                        channels: response.audio_channel_count,
                        sampleRate: response.audio_sample_rate,
                        streams: response.audio_streams,
                        coupledStreams: response.audio_coupled_streams,
                        samplesPerFrame: response.audio_samples_per_frame,
                        mapping: response.audio_mapping
                    },
                    microphoneType: null,
                    capabilities: { touch: true },
                    appName: response.app_name ?? "Unknown",
                }

                if (this.onconnect) {
                    this.onconnect(this.connectData)
                }
            } else if ("Stats" in message) {
                if ("Pong" in message.Stats) {
                    this.stats.pong(message.Stats.Pong)
                } else if ("RelayRtt" in message.Stats) {
                    const relayRtt = message.Stats.RelayRtt
                    this.stats.relayRtt(relayRtt.rtt_ms, relayRtt.rtt_variance_ms)
                }
            } else if ("HostError" in message) {
                this.logger?.debug(`Host failed with code ${message.HostError.code}`, { type: "fatalDescription" })

                this.close()
            }
        } else if (data instanceof ArrayBuffer) {
            const view = new Uint8Array(data)
            if (view.byteLength <= 1) return
            const channel = view[0]

            if (channel == WebSocketChannel.CONTROL) {
                this.controlStream.onRawPacket(view.subarray(1))
            } else if (channel == WebSocketChannel.VIDEO) {
                if (view.byteLength <= 6) return // Channel, frame type, timestamp and payload.
                this.stats.videoMessage(view.byteLength)
                if (!this.videoPipeline) {
                    this.missedStartupVideo = true
                    return
                }
                this.videoPipeline.submitData(view.subarray(1))
                if ("pollRequestIdr" in this.videoPipeline && typeof this.videoPipeline.pollRequestIdr == "function" && this.videoPipeline.pollRequestIdr()) {
                    this.logger?.debug("requesting idr")

                    this.controlStream.sendRaw(new ControlPacket.RequestIdr())
                }
            } else if (channel == WebSocketChannel.AUDIO) {
                this.stats.audioMessage(view.byteLength)
                this.audioPipeline?.submitData(view.subarray(1))
            }
        }
    }

    // -- Connect
    private options: TransportOptions | null = null
    async startStream(options: TransportOptions): Promise<void> {
        this.logger?.debug("Waiting for Web Socket to open")

        await this.onOpen
        if (this.dispatchedClosed || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("WebSocket closed before stream startup")
        }
        this.options = options

        this.logger?.debug("Web Socket opened, sending stream request")

        this.sendMessage({
            Request: {
                host_id: options.hostId,
                app_id: options.appId,
                width: options.width,
                height: options.height,
                fps: options.fps,
                bitrate: options.bitrate,
                hdr: options.hdr,
                local_audio_play_mode: options.localAudioPlayMode,
                supported_codecs: createSupportedVideoFormatsBits(options.supportedCodecs),
                preferred_codecs: options.preferredCodecs ? createSupportedVideoFormatsBits(options.preferredCodecs) : 0,
            }
        })
    }

    private videoPipeline: DataPipe | null = null
    private missedStartupVideo = false

    async connectVideoPipeline(pipeline: Pipeline): Promise<Pipe> {
        if (!this.connectData) {
            throw "web socket stream not yet connected!"
        }

        const inputType = pipelineInputType(pipeline)
        if (inputType != "data") {
            this.logger?.debug(`invalid web socket video pipeline ${pipelineToString(pipeline)}`, { type: "fatalDescription" })
            throw "error"
        }

        this.videoPipeline = await buildPipeline(pipeline, this.logger) as DataPipe
        // The first keyframe can arrive during asynchronous pipeline selection.
        // Request one fresh frame instead of queuing stale startup video.
        if (this.missedStartupVideo) {
            this.missedStartupVideo = false
            this.controlStream.sendRaw(new ControlPacket.RequestIdr())
        }
        return this.videoPipeline
    }

    private audioPipeline: DataPipe | null = null

    async connectAudioPipeline(pipeline: Pipeline): Promise<Pipe> {
        if (!this.connectData) {
            throw "web socket stream not yet connected!"
        }

        const inputType = pipelineInputType(pipeline)
        if (inputType != "data") {
            this.logger?.debug(`invalid web socket audio pipeline type ${pipelineToString(pipeline)}`, { type: "fatalDescription" })
            throw "error"
        }

        this.audioPipeline = await buildPipeline(pipeline, this.logger) as DataPipe
        return this.audioPipeline
    }

    async connectMicrophonePipeline(_pipeline: Pipeline): Promise<Pipe | null> {
        // TODO
        return null
    }

    resetStats() {
        this.stats.reset()
    }

    async getStats(): Promise<Record<string, StatValue>> {
        if (!this.connectData || this.ws.readyState !== WebSocket.OPEN || this.dispatchedClosed) {
            return {}
        }

        const { codec, width, height } = this.connectData.videoSetup
        const out: Record<string, StatValue> = this.stats.sample(id => this.sendMessage({ Stats: { Ping: id } }))
        out.codec = String(codec).toUpperCase()
        if (width > 0 && height > 0) {
            out.resolution = `${width}×${height}`
        }
        return out
    }

    private dispatchedClosed: boolean = false
    async close(): Promise<void> {
        if (this.dispatchedClosed) return
        this.dispatchedClosed = true
        this.resetStats()
        this.controlStream.close()
        this.ws.close()
        this.onclose?.(this.wasConnected ? "failed" : "failednoconnect")
    }
}

class WebSocketControlStream extends WebSocketInput implements IControlStream {
    onreceive: ((packet: ControlPacket) => void) | null = null

    private config: ControlPacketConfig

    constructor(ws: WebSocket, config: ControlPacketConfig) {
        // StreamInput attaches only after startStream has opened the socket.
        // Never queue stale control packets for a closing or closed socket.
        super(new InputBatcher(), () => ws.readyState === WebSocket.OPEN, packet => {
            const payload = controlPacketSerialize(config, packet)
            if (!payload) return
            const message = new Uint8Array(1 + payload.byteLength)
            message[0] = WebSocketChannel.CONTROL
            message.set(new Uint8Array(payload), 1)
            ws.send(message)
        }, (deltaX, deltaY) => new ControlPacket.MouseMoveRelative({ deltaX, deltaY }))
        this.config = config
    }

    onRawPacket(packetBuffer: Uint8Array) {
        const packet = controlPacketDeserialize(this.config, PacketDirection.ClientBound, packetBuffer.slice().buffer)
        if (this.onreceive && packet) {
            this.onreceive(packet)
        } else if (!packet) {
            console.debug("failed to deserialize packet")
        }
    }
}
