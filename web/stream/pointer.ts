export type CaptureMode = "prefer" | "strict" | "standard"
export type CaptureResult = "raw" | "standard" | "fallback" | "unknown" | "unavailable" | "denied"
export type PointerPreferences = {
    capture: CaptureMode
    sensitivity: number
    invert: boolean
    interval: 1 | 2 | 4 | 8
}

export const POINTER_KEY = "moonlight.pointer.v1"

export function pointerPreferences(value?: Partial<PointerPreferences> | null): PointerPreferences {
    const { capture, sensitivity, invert, interval } = value ?? {}
    return {
        capture: capture === "strict" || capture === "standard" ? capture : "prefer",
        sensitivity: typeof sensitivity === "number" && Number.isFinite(sensitivity)
            ? Math.min(3, Math.max(0.1, Math.round(sensitivity * 20) / 20)) : 1,
        invert: invert === true,
        interval: interval === 1 || interval === 2 || interval === 8 ? interval : 4
    }
}

export function loadPointerPreferences(): PointerPreferences {
    try {
        return pointerPreferences(JSON.parse(localStorage.getItem(POINTER_KEY) ?? "null"))
    } catch {
        return pointerPreferences()
    }
}

export function savePointerPreferences(settings: PointerPreferences) {
    try {
        localStorage.setItem(POINTER_KEY, JSON.stringify(settings))
    } catch {
        // Private browsing and storage quotas must not prevent live adjustments.
    }
}

// Older browsers announce success via events. Never issue another request
// just because the first one returned undefined.
function legacyLock(target: Element): Promise<boolean> {
    const doc = target.ownerDocument
    if (doc.pointerLockElement === target) return Promise.resolve(true)
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timeout)
            doc.removeEventListener("pointerlockchange", done)
            doc.removeEventListener("pointerlockerror", done)
            resolve(doc.pointerLockElement === target)
        }
        const timeout = setTimeout(done, 5000)
        doc.addEventListener("pointerlockchange", done)
        doc.addEventListener("pointerlockerror", done)
    })
}

export async function capturePointer(target: Element, mode: CaptureMode): Promise<CaptureResult> {
    const doc = target.ownerDocument
    const raw = mode !== "standard"
    let optionRead = false
    try {
        const result = raw ? target.requestPointerLock({
            get unadjustedMovement() {
                optionRead = true
                return true
            }
        }) : target.requestPointerLock()
        const modern = !!result
        if (modern) await result
        else if (!await legacyLock(target)) return "denied"

        if (doc.pointerLockElement !== target) return "denied"
        if (!raw) return "standard"
        if (modern && optionRead) return "raw"
        if (mode !== "strict") return "unknown"
        doc.exitPointerLock()
        return "unavailable"
    } catch (error) {
        // Only retry an explicitly unsupported option, once, if fallback is allowed.
        if (!raw || (error as Error)?.name !== "NotSupportedError") return "denied"
        if (mode === "strict") return "unavailable"
        const fallback = await capturePointer(target, "standard")
        return fallback === "standard" ? "fallback" : "denied"
    }
}

// Carry fractional motion across signed 16-bit reports. Bound the work even
// for anomalous platform deltas.
export class RelativeMotion {
    private x = 0
    private y = 0

    reset() {
        this.x = this.y = 0
    }

    move(dx: number, dy: number, send: (x: number, y: number) => void) {
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
        this.x += dx
        this.y += dy
        // A decimal gain such as 0.1 can sum to 0.9999999999999999.
        const wholeX = Math.trunc(this.x + Math.sign(this.x) * 1e-10)
        const wholeY = Math.trunc(this.y + Math.sign(this.y) * 1e-10)
        this.x -= wholeX
        this.y -= wholeY

        let x = wholeX, y = wholeY
        for (let i = 0; i < 4 && (x || y); i++) {
            const partX = Math.max(-32768, Math.min(32767, x))
            const partY = Math.max(-32768, Math.min(32767, y))
            send(partX || 0, partY || 0)
            x -= partX
            y -= partY
        }
    }
}
