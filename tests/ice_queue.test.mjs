import assert from "node:assert/strict"
import test from "node:test"
import { IceCandidateQueue } from "../web/stream/transport/ice_queue.ts"

const location = "/stream/1"

function fixture(t, patch = async () => {}) {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const sent = []
    const failures = []
    const queue = new IceCandidateQueue((url, fragment) => {
        sent.push([url, fragment])
        return patch()
    }, (...args) => failures.push(args))
    const tick = async (ms = 0) => {
        t.mock.timers.tick(ms)
        await Promise.resolve()
    }
    return { queue, sent, failures, tick }
}

test("ICE gathering can finish before the answer supplies a location", async t => {
    const { queue, sent, tick } = fixture(t)
    queue.add("candidate:first")
    queue.add("candidate:second")
    queue.add("")
    queue.add(null)
    queue.add(undefined)
    queue.setLocation(null)
    await tick(5000)
    assert.deepEqual(sent, [])
    queue.setLocation(location)
    await tick()
    assert.deepEqual(sent, [[location, "a=candidate:first\r\na=candidate:second"]])
})

test("ICE preserves candidates arriving during a PATCH without overlapping requests", async t => {
    const first = Promise.withResolvers()
    const { queue, sent, tick } = fixture(t, () => first.promise)
    queue.setLocation(location)
    await tick()
    assert.equal(sent.length, 0)
    queue.add("candidate:first")
    await tick()
    queue.add("candidate:second")
    queue.add("candidate:third")
    await tick(5000)
    assert.deepEqual(sent, [[location, "a=candidate:first"]])
    first.resolve()
    await first.promise
    await tick()
    assert.deepEqual(sent[1], [location, "a=candidate:second\r\na=candidate:third"])
    await tick(5000)
    assert.equal(sent.length, 2)
})

test("ICE retries only the failed batch once and reports no candidate data", async t => {
    let attempts = 0
    const { queue, sent, failures, tick } = fixture(t, async () => {
        if (++attempts <= 2) throw Error("private signaling details")
    })
    queue.setLocation(location)
    queue.add("candidate:first")
    await tick()
    queue.add("candidate:second")
    await tick(249)
    assert.equal(sent.length, 1)
    await tick(1)
    await tick()
    await tick(5000)
    assert.deepEqual(sent, [
        [location, "a=candidate:first"],
        [location, "a=candidate:first"],
        [location, "a=candidate:second"]
    ])
    assert.deepEqual(failures, [[]])
})

test("ICE close clears a pending retry and ignores late callbacks", async t => {
    const { queue, sent, failures, tick } = fixture(t, () => { throw Error("offline") })
    queue.add("candidate:first")
    queue.setLocation(location)
    await tick()
    queue.close()
    queue.close()
    queue.add("candidate:late")
    queue.setLocation("/stream/2")
    await tick(5000)
    assert.equal(sent.length, 1)
    assert.deepEqual(failures, [])
})

test("ICE close during a PATCH prevents both retries and later batches", async t => {
    const first = Promise.withResolvers()
    const { queue, sent, failures, tick } = fixture(t, () => first.promise)
    queue.add("candidate:first")
    queue.setLocation(location)
    await tick()
    queue.add("candidate:second")
    queue.close()
    first.reject(Error("closed"))
    await Promise.resolve()
    await tick(5000)
    assert.equal(sent.length, 1)
    assert.deepEqual(failures, [])
})
