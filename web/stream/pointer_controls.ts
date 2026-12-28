import type { Translations } from "../i18n"
import type { MouseScrollMode, StreamInputConfig } from "./input"
import { CaptureMode, CaptureResult, PointerPreferences, pointerPreferences } from "./pointer"
import style from "../styles/pointer.css"

type Status = CaptureResult | "unlocked" | "requesting" | "released"
type Labels = Translations["pointer"]

export class PointerControls {
    readonly panel = document.createElement("details")
    private readonly status = document.createElement("span")
    private readonly label: Labels
    private readonly capture = document.createElement("select")
    private readonly interval = document.createElement("select")
    private readonly sensitivity = document.createElement("input")
    private readonly amount = document.createElement("output")
    private readonly invert = document.createElement("input")
    private readonly wheel = document.createElement("select")
    private readonly defaultWheel: MouseScrollMode
    private readonly apply: (settings: PointerPreferences, wheel: MouseScrollMode) => void

    constructor(label: Labels, config: StreamInputConfig, apply: PointerControls["apply"]) {
        style.use()
        this.label = label
        this.apply = apply
        this.defaultWheel = config.mouseScrollMode
        this.panel.className = "pointer-panel"
        const summary = document.createElement("summary")
        summary.append(label.title, this.status)
        this.status.setAttribute("role", "status")
        this.setStatus("unlocked")
        this.panel.append(summary)

        this.capture.add(new Option(label.prefer, "prefer"))
        this.capture.add(new Option(label.strict, "strict"))
        this.capture.add(new Option(label.standard, "standard"))
        this.row(label.capture, this.capture)

        const hint = document.createElement("p")
        hint.textContent = label.help
        this.panel.append(hint)

        this.sensitivity.type = "range"
        this.sensitivity.min = "0.1"
        this.sensitivity.max = "3"
        this.sensitivity.step = "0.05"
        this.sensitivity.id = "pointer-sensitivity"
        const slider = this.row(label.sensitivity, this.sensitivity)
        slider.className = "pointer-gain"
        slider.append(this.amount)
        this.amount.htmlFor.add(this.sensitivity.id)

        this.invert.type = "checkbox"
        this.row(label.invert, this.invert)
        for (const ms of [1, 2, 4, 8]) this.interval.add(new Option(ms + " ms", String(ms)))
        this.row(label.pacing, this.interval)
        this.interval.disabled = true
        this.wheel.add(new Option(label.smooth, "highres"))
        this.wheel.add(new Option(label.steps, "normal"))
        this.row(label.wheel, this.wheel)

        const reset = document.createElement("button")
        reset.type = "button"
        reset.textContent = label.reset
        reset.addEventListener("click", () => {
            this.sync(pointerPreferences(), this.defaultWheel)
            this.update()
        })
        const shortcuts = document.createElement("p")
        shortcuts.textContent = label.shortcuts
        this.panel.append(shortcuts, reset)
        this.sync(config.pointer, config.mouseScrollMode)
        this.panel.addEventListener("input", () => this.update())
    }

    private row(text: string, element: HTMLInputElement | HTMLSelectElement) {
        const row = document.createElement("label")
        row.append(text, element)
        this.panel.append(row)
        return row
    }

    private update() {
        const settings = pointerPreferences({
            capture: this.capture.value as CaptureMode,
            invert: this.invert.checked,
            sensitivity: this.sensitivity.valueAsNumber,
            interval: Number(this.interval.value) as PointerPreferences["interval"]
        })
        this.amount.value = settings.sensitivity.toFixed(2) + "×"
        this.apply(settings, this.wheel.value as MouseScrollMode)
    }

    private sync(settings: PointerPreferences, wheel: MouseScrollMode) {
        this.capture.value = settings.capture
        this.invert.checked = settings.invert
        this.interval.value = String(settings.interval)
        this.wheel.value = wheel
        this.sensitivity.valueAsNumber = settings.sensitivity
        this.amount.value = settings.sensitivity.toFixed(2) + "×"
    }

    adjust(up: boolean) {
        if (up) this.sensitivity.stepUp()
        else this.sensitivity.stepDown()
        this.update()
        return this.amount.value
    }

    setStatus(status: Status) {
        this.status.textContent = this.label[status]
        this.status.dataset.state = status
        return this.label[status]
    }

    enablePacing(enabled: boolean) {
        this.interval.disabled = !enabled
    }

    open() {
        this.panel.open = true
        this.capture.focus({ preventScroll: true })
        this.panel.scrollIntoView({ block: "nearest" })
    }
}
