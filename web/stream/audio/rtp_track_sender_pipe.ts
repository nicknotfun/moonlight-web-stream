import { TrackAudioPlayer } from ".";
import { globalObject } from "../../util";
import { Pipe, PipeInfo } from "../pipeline";
import { addPipePassthrough } from "../pipeline/pipes";

export class RtpTrackSenderPipe implements TrackAudioPlayer {
    static readonly pipeName = "RtpTrackSender"

    static readonly type = "audiotrack"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: "RTCRtpSender" in globalObject(),
        }
    }

    readonly implementationName: string = "rtp_audio_track_sender"

    private sender: RTCRtpSender | null = null

    constructor() {
        addPipePassthrough(this)
    }

    setRtpSender(sender: RTCRtpSender) {
        this.sender = sender
    }

    async setTrack(track: MediaStreamTrack) {
        // WebRTC attaches the sender before exposing the microphone to the UI.
        if (!this.sender) throw new Error("Microphone sender unavailable")
        await this.sender.replaceTrack(track)
    }

    cleanup(): void {
        const sender = this.sender
        this.sender = null
        // The peer may have already closed. Capture is stopped by MicrophonePipe.
        void sender?.replaceTrack(null).catch(() => {})
    }

    getBase(): Pipe | null {
        return null
    }
}
