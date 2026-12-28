import { globalObject } from "../../util"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough } from "../pipeline/pipes"
import type { StatValue } from "../stats"
import { AudioPlayerSetup, TrackAudioPlayer } from "./index"

export class AudioElementPlayer implements TrackAudioPlayer {
    static readonly pipeName = "AudioElementPlayer"

    static readonly type = "audiotrack"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: "HTMLAudioElement" in globalObject() && "srcObject" in HTMLAudioElement.prototype,
        }
    }

    readonly implementationName: string = "audio_element"

    private audioElement = document.createElement("audio")
    private track: MediaStreamTrack | null = null
    private activated = false
    private attempt = 0
    private failure: "Blocked" | "Playback error" | null = null

    constructor() {
        this.implementationName = "audio_element"

        this.audioElement.classList.add("audio-stream")
        this.audioElement.preload = "none"
        this.audioElement.controls = false
        this.audioElement.autoplay = true
        this.audioElement.muted = true

        addPipePassthrough(this)
    }

    setup(_setup: AudioPlayerSetup) {
        return true
    }
    cleanup(): void {
        ++this.attempt
        this.activated = false
        this.failure = null
        this.track = null
        this.audioElement.pause()
        this.audioElement.srcObject = null
    }

    setTrack(track: MediaStreamTrack): void {
        ++this.attempt
        this.failure = null
        this.track = track
        // A WebSocket decoder can supply the track after the first gesture.
        if (this.activated) this.onUserInteraction(true)
        else this.audioElement.srcObject = new MediaStream([track])
    }

    onUserInteraction(restartAudio = false): void {
        this.activated = true
        if (!this.track) return
        const audio = this.audioElement
        if (!restartAudio && !audio.muted && !audio.paused && !this.failure) return

        const attempt = ++this.attempt
        if (restartAudio) {
            // Reattach only the playback sink. The receiver owns the live track.
            audio.pause()
            audio.srcObject = new MediaStream([this.track])
        }
        audio.muted = false
        this.failure = null
        // Start synchronously while this gesture still grants playback.
        void audio.play().catch(error => {
            if (this.attempt !== attempt) return
            this.failure = error?.name === "NotAllowedError" ? "Blocked" : "Playback error"
        })
    }

    async reportStats(stats: Record<string, StatValue>): Promise<void> {
        const audio = this.audioElement
        if (!this.track) stats.playbackState = "Waiting for audio"
        else if (this.track.readyState === "ended") stats.playbackState = "Track ended"
        else if (this.failure) stats.playbackState = this.failure
        else if (audio.error) stats.playbackState = "Playback error"
        else if (audio.muted || !audio.volume) stats.playbackState = "Muted"
        else if (audio.paused) stats.playbackState = "Paused"
        else if (!this.track.enabled) stats.playbackState = "Track disabled"
        else if (this.track.muted || audio.readyState < 2) stats.playbackState = "Waiting for audio"
        else stats.playbackState = "Playing"
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.audioElement)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.audioElement)
    }

    getBase(): Pipe | null {
        return null
    }
}
