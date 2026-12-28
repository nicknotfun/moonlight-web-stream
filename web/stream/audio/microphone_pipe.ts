import { TrackAudioPlayer } from ".";
import { showNotification } from "../../component/notification";
import { globalObject } from "../../util";
import { Logger } from "../log";
import { Pipe, PipeInfo } from "../pipeline";
import { addPipePassthrough } from "../pipeline/pipes";

export class MicrophonePipe implements Pipe {
    static readonly pipeName = "MicrophonePipe"

    static readonly baseType = "audiotrack"
    static readonly type = "none"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: typeof globalObject().navigator?.mediaDevices?.getUserMedia == "function"
        }
    }

    readonly implementationName: string

    private logger: Logger | null = null

    private base: TrackAudioPlayer

    private microphoneTrack: MediaStreamTrack | null = null

    constructor(base: TrackAudioPlayer, logger?: Logger) {
        this.implementationName = `microphone -> ${base.implementationName}`

        this.logger = logger ?? null

        this.base = base

        addPipePassthrough(this)
    }

    private requested = false
    private closed = false

    private async tryRequestMicrophone() {
        if (this.closed || this.requested) return
        this.requested = true

        try {
            // Permission prompts can outlive the entire session.
            const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
            const track = microphone.getAudioTracks()[0]
            for (const candidate of microphone.getTracks()) {
                if (this.closed || candidate !== track) candidate.stop()
            }
            if (this.closed) return
            if (!track) throw new Error("No microphone track")
            this.microphoneTrack = track
            await this.base.setTrack(track)
        } catch {
            if (this.closed) return
            this.microphoneTrack?.stop()
            this.microphoneTrack = null
            this.logger?.debug("Failed to start microphone")
            showNotification("Failed to start microphone")
        }
    }

    onUserInteraction() {
        if (this.closed) return
        void this.tryRequestMicrophone()

        if ("onUserInteraction" in this.base && typeof this.base.onUserInteraction == "function") {
            return this.base.onUserInteraction(...arguments)
        }
    }

    cleanup() {
        if (this.closed) return
        this.closed = true
        this.microphoneTrack?.stop()
        this.microphoneTrack = null
        if ("cleanup" in this.base && typeof this.base.cleanup == "function") {
            this.base.cleanup()
        }
    }

    getBase(): Pipe | null {
        return this.base
    }
}
