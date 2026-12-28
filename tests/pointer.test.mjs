import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { Script } from "node:vm"
import ts from "typescript"
import { capturePointer, pointerPreferences, RelativeMotion } from "../web/stream/pointer.ts"

function pointerTarget(handler) {
    const doc = new EventTarget()
    const calls = []
    const target = {
        ownerDocument: doc,
        requestPointerLock(options) {
            calls.push(options)
            return handler(options, () => {
                doc.pointerLockElement = target
                doc.dispatchEvent(new Event("pointerlockchange"))
            }, () => doc.dispatchEvent(new Event("pointerlockerror")))
        }
    }
    doc.exitPointerLock = () => { doc.pointerLockElement = null }
    return { doc, target, calls }
}

test("raw success requires the option to be consumed and the target to own capture", async () => {
    const { target, calls } = pointerTarget(async (options, lock) => {
        assert.equal(options.unadjustedMovement, true)
        lock()
    })
    assert.equal(await capturePointer(target, "strict"), "raw")
    assert.equal(calls.length, 1)
    const ignored = pointerTarget(async (_, lock) => lock())
    assert.equal(await capturePointer(ignored.target, "prefer"), "unknown")
    const missing = pointerTarget(async options => options.unadjustedMovement)
    assert.equal(await capturePointer(missing.target, "prefer"), "denied")
})

test("only an unsupported raw option permits a single standard retry", async () => {
    const unsupported = async (options, lock, fail) => {
        if (!options) return lock()
        fail()
        throw new DOMException("", "NotSupportedError")
    }
    for (const [choice, result, count] of [["prefer", "fallback", 2], ["strict", "unavailable", 1], ["standard", "standard", 1]]) {
        const { target, calls } = pointerTarget(unsupported)
        assert.equal(await capturePointer(target, choice), result)
        assert.equal(calls.length, count)
    }
    const denied = pointerTarget(async () => { throw new DOMException("", "NotAllowedError") })
    assert.equal(await capturePointer(denied.target, "prefer"), "denied")
    assert.equal(denied.calls.length, 1)
})

test("legacy events cannot double request or silently downgrade raw-only", async () => {
    for (const [mode, expected] of [["prefer", "unknown"], ["strict", "unavailable"], ["standard", "standard"]]) {
        const { target, calls, doc } = pointerTarget((_, lock) => queueMicrotask(lock))
        assert.equal(await capturePointer(target, mode), expected)
        assert.equal(calls.length, 1)
        assert.equal(doc.pointerLockElement, mode === "strict" ? null : target)
    }
    const rejected = pointerTarget((_, __, fail) => queueMicrotask(fail))
    assert.equal(await capturePointer(rejected.target, "prefer"), "denied")
    assert.equal(rejected.calls.length, 1)
})

test("capture settings reject corrupt or excessive locally stored values", () => {
    assert.deepEqual(pointerPreferences({ capture: "bad", interval: 0, invert: "false", sensitivity: NaN }),
        { capture: "prefer", interval: 4, invert: false, sensitivity: 1 })
    assert.equal(pointerPreferences({ sensitivity: -23 }).sensitivity, 0.1)
    assert.equal(pointerPreferences({ sensitivity: 200 }).sensitivity, 3)
    assert.equal(pointerPreferences(null).sensitivity, 1)
})

test("signed movement retains fractions at low gain and splits large reports", () => {
    const motion = new RelativeMotion()
    const packets = []
    const send = (x, y) => packets.push([x, y])
    for (let i = 0; i < 10; i++) motion.move(.1, -.1, send)
    motion.move(.9, .9, send)
    motion.reset()
    motion.move(.1, .1, send)
    motion.move(NaN, 100, send)
    motion.reset()
    motion.move(-32770, 32770, send)
    assert.deepEqual(packets, [[1, -1], [-32768, 32767], [-2, 3]])
})

// Run the actual browser input handler with a recording control stream.
const source = readFileSync(new URL("../web/stream/input.ts", import.meta.url), "utf8")
const script = new Script(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText)
function fixture() {
    const ClientInputEvent = {}
    for (const tag of ["MouseMoveRelative", "MouseMoveAbsolute", "MouseButton", "MouseScrollVertical",
        "MouseScrollHorizontal", "ControllerConnect", "ControllerDisconnect", "ControllerState"]) {
        ClientInputEvent[tag] = class {
            constructor(data) { Object.assign(this, { tag, ...data }) }
        }
    }
    const imports = {
        "./pointer": { pointerPreferences, RelativeMotion },
        "./mouse": { convertToButton: e => e.button },
        "./gamepad": {
            emptyGamepadState: () => ({}), extractGamepadState: pad => pad.state, areGamepadStatesEqual: (a,b) => a === b
        },
        "../uniffi/moonlight_common_bindings": {
            ClientInputEvent, MouseButtonAction: { Press: 1, Release: 0 }, ControllerType: { Unknown: 0 }
        }
    }
    const exports = {}, pads = [], sent = [], intervals = []
    script.runInNewContext({ exports, EventTarget, require: name => imports[name], performance,
        window: { setInterval: () => 1, clearInterval() {} }, navigator: { getGamepads: () => pads } })
    const input = new exports.StreamInput()
    const set = patch => input.setConfig({ ...input.getConfig(), ...patch })
    input.setControlStream({ send: item => sent.push(item), setPointerInterval: ms => intervals.push(ms) })
    input.onStreamStart({ touch: true }, [3200, 1800])
    const rect = { left: 0, top: 0, width: 800, height: 450 }
    return { input, pads, set, sent, intervals, rect }
}

test("raw input bypasses video scaling and accepts live interval, gain and Y changes", () => {
    const { input, set, sent, intervals, rect } = fixture()
    const move = { movementX: 3, movementY: -2 }
    set({ mouseMode: "relative" })
    input.onMouseMove(move, { ...rect, height: 0 })
    input.onMouseMove(move, rect)
    input.setRawPointer(true)
    input.onRawMove(move)
    set({ pointer: pointerPreferences({ sensitivity: .5, invert: true, interval: 2 }) })
    input.onRawMove(move)
    input.onRawMove(move)
    assert.deepEqual(sent.map(e => [e.deltaX, e.deltaY]), [[12,-8], [3,-2], [1,1], [2,1]])
    assert.deepEqual(intervals, [4,2])
})

test("release on mode change, blur and transport detach is idempotent", () => {
    const { input, set, sent, rect } = fixture()
    const event = { button: 0 }
    input.onMouseDown(event, rect)
    input.onMouseDown(event, rect)
    set({ mouseMode: "relative" })
    input.onMouseDown(event, rect)
    input.releaseInput()
    input.releaseInput()
    input.onMouseDown(event, rect)
    input.setControlStream(null)
    assert.equal(input.onMouseUp(event), false)
    assert.deepEqual(sent.map(e => e.action), [1,0,1,0,1,0])
})

test("stepped wheels accumulate symmetrically and do not send the idle axis", () => {
    const { input, set, sent } = fixture()
    set({ mouseScrollMode: "normal" })
    for (const deltaY of [1, 1, 1, -2, -1]) input.onMouseWheel({ deltaMode: 1, deltaX: 0, deltaY })
    assert.deepEqual(sent.map(e => e.scrollY), [-120, 120])
})

test("a disconnected controller does not starve later gamepads or corrupt reused slots", () => {
    const { input, sent, pads } = fixture()
    const connect = index => {
        pads[index] = { index, mapping: "standard", state: { leftStickX: .25 } }
        input.onGamepadConnect(pads[index])
    }
    connect(2)
    connect(4)
    input.onGamepadDisconnect({ gamepad: pads[2] })
    input.onGamepadUpdate()
    connect(6)
    assert.deepEqual(sent.map(e => [e.tag, e.controllerNumber]), [
        ["ControllerConnect", 0], ["ControllerConnect", 1], ["ControllerDisconnect", 0],
        ["ControllerState", 1], ["ControllerConnect", 0]
    ])
})
