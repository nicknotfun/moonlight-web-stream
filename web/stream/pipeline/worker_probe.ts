import type { PipeInfo, Pipeline } from "./index"
import type { ToMainMessage, ToWorkerMessage } from "./worker_types"

// Probes run in parallel before transport selection. A worker that fails to
// load must leave the main-thread playback options available.
const PROBE_TIMEOUT_MS = 3000

export async function probeWorkerPipeline(pipeline: Pipeline, createWorker: () => Worker | null): Promise<PipeInfo> {
    const unsupported = { environmentSupported: false }
    let probe: Worker | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const worker = createWorker()
        if (!worker) return unsupported
        probe = worker

        return await new Promise<PipeInfo>(resolve => {
            const fail = () => resolve(unsupported)
            timer = setTimeout(fail, PROBE_TIMEOUT_MS)
            worker.onmessage = ({ data }: MessageEvent<ToMainMessage>) => {
                if (!data || typeof data !== "object") return fail()
                if ("log" in data) return
                if ("checkSupport" in data && typeof data.checkSupport?.environmentSupported === "boolean") {
                    resolve(data.checkSupport)
                } else {
                    fail()
                }
            }
            worker.onerror = event => {
                event.preventDefault()
                fail()
            }
            worker.onmessageerror = fail
            worker.postMessage({ checkSupport: pipeline } satisfies ToWorkerMessage)
        })
    } catch {
        // Worker construction or postMessage can fail synchronously.
        return unsupported
    } finally {
        clearTimeout(timer)
        probe?.terminate()
    }
}
