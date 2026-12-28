type Patch = (location: string, trickleIceSdpFrag: string) => Promise<unknown>

// One queue per WHEP resource. Gathering can finish before the POST returns
// its Location, and more candidates can arrive while a PATCH is in flight.
export class IceCandidateQueue {
    private readonly patch: Patch
    private readonly onFailure?: () => void
    private location: string | null = null
    private pending: string[] = []
    private retry: string | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private sending = false
    private closed = false

    constructor(patch: Patch, onFailure?: () => void) {
        this.patch = patch
        this.onFailure = onFailure
    }

    setLocation(location: string | null) {
        if (this.closed || !location || this.location) return
        this.location = location
        this.schedule()
    }

    add(candidate?: string | null) {
        if (this.closed || !candidate) return
        this.pending.push(candidate)
        this.schedule()
    }

    close() {
        this.closed = true
        this.location = null
        this.pending = []
        this.retry = null
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
    }

    private schedule() {
        if (!this.location || this.sending || this.timer !== null) return
        if (!this.retry && !this.pending.length) return
        // Coalesce candidates from the same turn. Retry a failed batch once.
        this.timer = setTimeout(() => this.flush(), this.retry ? 250 : 0)
    }

    private async flush() {
        this.timer = null
        if (!this.location) return
        const retry = this.retry
        const fragment = retry ?? this.pending.splice(0).map(x => `a=${x}`).join("\r\n")
        this.retry = null
        this.sending = true
        try {
            await this.patch(this.location, fragment)
        } catch {
            if (this.closed) return
            if (retry) this.onFailure?.()
            else this.retry = fragment
        } finally {
            this.sending = false
            this.schedule()
        }
    }
}
