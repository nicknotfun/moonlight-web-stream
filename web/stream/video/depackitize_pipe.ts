import { Logger } from "../log"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough, DataPipe } from "../pipeline/pipes"
import { allVideoCodecs } from "../video"
import { DataVideoRenderer, VideoRendererSetup } from "./index"
import { readWebSocketFrame } from "./ws_frame"

export class DepacketizeVideoPipe implements DataPipe {
    static readonly pipeName = "DepacketizeVideoPipe"

    static readonly baseType = "videodata"
    static readonly type = "data"

    static async getInfo(): Promise<PipeInfo> {
        // no link
        return {
            environmentSupported: true,
            supportedVideoCodecs: allVideoCodecs()
        }
    }

    readonly implementationName: string

    private base: DataVideoRenderer

    private lastTimestampMicroseconds = 0

    constructor(base: DataVideoRenderer, logger?: Logger) {
        this.implementationName = `depacketize_video -> ${base.implementationName}`
        this.base = base

        addPipePassthrough(this)
    }

    submitData(buffer: Uint8Array) {
        const unit = readWebSocketFrame(buffer, this.lastTimestampMicroseconds)
        if (!unit) return
        this.base.submitDecodeUnit(unit)
        this.lastTimestampMicroseconds = unit.timestampMicroseconds
    }

    setup(setup: VideoRendererSetup) {
        if ("setup" in this.base && typeof this.base.setup == "function") {
            return this.base.setup(...arguments)
        }
    }

    getBase(): Pipe | null {
        return this.base
    }
}
