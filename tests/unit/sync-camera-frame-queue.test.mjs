import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncCameraFrameQueue, canQueueSyncCamera } from '../../public/js/sync/cameraFrameQueue.js'

const bounded = { timeout: 5000 }
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
function setup(t) {
    const saved = new Map(['MediaStreamTrackProcessor', 'createImageBitmap', 'VideoFrame'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
    const frames = [], bitmaps = [], uploads = [], readers = [], errors = []
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const h = { track, frames, bitmaps, uploads, readers, errors, current: true, delayedBitmap: null, delayBitmap: false, onUpload: null, owners: [] }
    globalThis.MediaStreamTrackProcessor = class {
        constructor(options) {
            assert.equal(options.track, track)
            assert.equal(options.maxBufferSize, 4)
            const reader = {
                pending: null, cancels: 0, releases: 0,
                read() { assert.equal(this.pending, null); return new Promise((resolve, reject) => { this.pending = { resolve, reject } }) },
                cancel() { this.cancels++; if (this.pending) { const { resolve } = this.pending; this.pending = null; resolve({ done: true }) } return Promise.resolve() },
                releaseLock() { assert.equal(this.pending, null); this.releases++ },
            }
            readers.push(reader)
            this.readable = { getReader: () => reader }
        }
    }
    globalThis.createImageBitmap = () => {
        const bitmap = { width: 1920, height: 1080, closes: 0, close() { this.closes++ } }
        bitmaps.push(bitmap)
        return h.delayBitmap ? new Promise(resolve => { h.delayedBitmap = () => resolve(bitmap) }) : Promise.resolve(bitmap)
    }
    h.start = () => {
        const owner = new SyncCameraFrameQueue(track, {
            isCurrent: () => h.current,
            upload(bitmap) { uploads.push(bitmap); return h.onUpload?.(bitmap) ?? { width: bitmap.width, height: bitmap.height } },
            onError: error => errors.push(error),
        })
        h.owners.push(owner)
        return owner
    }
    h.deliver = async timestamp => {
        const frame = { timestamp, closes: 0, close() { this.closes++ } }
        frames.push(frame)
        const reader = readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
        return frame
    }
    t.after(async () => {
        h.delayedBitmap?.()
        await Promise.all(h.owners.map(owner => owner.stop()))
        for (const [key, descriptor] of saved) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor)
            else delete globalThis[key]
        }
    })
    return h
}

test('eligibility uses exact supported Sync names and required APIs', bounded, t => {
    const h = setup(t)
    for (const label of ['Sync Camera', 'sync camera', 'Sync Windows Virtual Camera']) assert.equal(canQueueSyncCamera({ ...h.track, kind: 'video', readyState: 'live', label }), true)
    for (const label of ['Physical Camera', 'My Sync Camera', 'Sync Camera Source', 'Sync']) assert.equal(canQueueSyncCamera({ kind: 'video', readyState: 'live', label }), false)
    globalThis.MediaStreamTrackProcessor = undefined
    assert.equal(canQueueSyncCamera(h.track), false)
})

test('FIFO waits for two, consumes one oldest per call, and refills after sustained starvation', bounded, async t => {
    const h = setup(t), owner = h.start()
    await h.deliver(100); owner.consume(); assert.equal(h.uploads.length, 0)
    await h.deliver(200); owner.consume(); assert.equal(h.uploads[0], h.bitmaps[0])
    owner.consume(); assert.equal(h.uploads[1], h.bitmaps[1])
    // Transient drain: solitary arrival consumes immediately without stutter
    await h.deliver(300); owner.consume(); assert.equal(h.uploads[2], h.bitmaps[2])
    // Sustained starvation: 3 consecutive empty consume calls re-arms buffering
    owner.consume(); owner.consume(); owner.consume()
    // Next solitary arrival waits for two frames to rebuild jitter reserve
    await h.deliver(400); owner.consume(); assert.equal(h.uploads.length, 3)
    await h.deliver(500); owner.consume(); assert.equal(h.uploads[3], h.bitmaps[3])
    await owner.stop()
    assert.ok(h.frames.every(frame => frame.closes === 1)); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('fourth pending bitmap closes oldest and retains fixed FIFO depth three', bounded, async t => {
    const h = setup(t), owner = h.start()
    for (const timestamp of [100, 200, 300, 400, 500]) await h.deliver(timestamp)
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.bitmaps[1].closes, 1)
    owner.consume(); assert.equal(h.uploads[0], h.bitmaps[2])
    await owner.stop(); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('same-track restart retains timestamp watermark; decreasing timestamps fail instead of resetting', bounded, async t => {
    const h = setup(t), first = h.start()
    await h.deliver(100); await first.stop()
    const second = h.start()
    await h.deliver(100); assert.equal(h.bitmaps.length, 1)
    await h.deliver(200); await h.deliver(150)
    await second.stop()
    assert.equal(second.active, false); assert.equal(h.errors.length, 1); assert.match(h.errors[0].message, /timestamp/)
    assert.throws(() => h.start(), /timestamp/)
    assert.ok(h.frames.every(frame => frame.closes === 1)); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('async upload retains bitmap, continues acquisition, and permits no overlapping consumption', bounded, async t => {
    const h = setup(t); let resolve
    h.onUpload = () => new Promise(done => { resolve = done })
    const owner = h.start(); await h.deliver(100); await h.deliver(200); owner.consume()
    await h.deliver(300); owner.consume(); assert.equal(h.uploads.length, 1); assert.equal(h.bitmaps[0].closes, 0)
    const stopped = owner.stop(); assert.equal(h.bitmaps[1].closes, 1); assert.equal(h.bitmaps[2].closes, 1)
    let settled = false; stopped.then(() => { settled = true }); await flush(); assert.equal(settled, false)
    resolve({ width: 1920, height: 1080 }); await stopped
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.readers[0].cancels, 1); assert.equal(h.readers[0].releases, 1)
})

test('stop during conversion closes frame immediately and eventual bitmap without upload', bounded, async t => {
    const h = setup(t); h.delayBitmap = true
    const owner = h.start(), frame = await h.deliver(100)
    assert.equal(frame.closes, 1)
    const stopped = owner.stop(); h.delayedBitmap(); await stopped
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.uploads.length, 0)
})

test('source change and reentrant upload failure close resources and stop ownership', bounded, async t => {
    const h = setup(t), owner = h.start()
    await h.deliver(100); await h.deliver(200)
    h.onUpload = () => { owner.stop(); throw new Error('upload failed') }
    owner.consume(); await owner.stop()
    assert.equal(h.errors.length, 1); assert.equal(h.uploads.length, 1); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('source invalidation while a read is pending closes arriving frame before conversion', bounded, async t => {
    const h = setup(t), owner = h.start()
    h.current = false; const frame = await h.deliver(100); await owner.stop()
    assert.equal(frame.closes, 1); assert.equal(h.bitmaps.length, 0); assert.equal(h.uploads.length, 0)
})

test('bitmap rejection reports once and closes every queued resource', bounded, async t => {
    const h = setup(t), owner = h.start(); await h.deliver(100)
    globalThis.createImageBitmap = () => Promise.reject(new Error('bitmap failed'))
    const frame = await h.deliver(200); await owner.stop()
    assert.equal(frame.closes, 1); assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.errors.length, 1); assert.equal(owner.active, false)
})

test('VideoFrame instances bypass createImageBitmap and queue directly to upload', bounded, async t => {
    let bitmapCalls = 0
    class MockVideoFrame {
        constructor(timestamp) {
            this.timestamp = timestamp
            this.displayWidth = 1920
            this.displayHeight = 1080
            this.width = 1920
            this.height = 1080
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame
    globalThis.createImageBitmap = () => {
        bitmapCalls++
        return Promise.resolve({ width: 1920, height: 1080, close() {} })
    }
    const h = setup(t)
    h.deliver = async timestamp => {
        const frame = new MockVideoFrame(timestamp)
        h.frames.push(frame)
        const reader = h.readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
        return frame
    }
    const owner = h.start()
    const f1 = await h.deliver(100)
    const f2 = await h.deliver(200)
    owner.consume()
    assert.equal(bitmapCalls, 0)
    assert.equal(h.uploads.length, 1)
    assert.equal(h.uploads[0], f1)
    owner.consume()
    assert.equal(h.uploads.length, 2)
    assert.equal(h.uploads[1], f2)
    await owner.stop()
    assert.equal(f1.closes, 1)
    assert.equal(f2.closes, 1)
})

test('useNativeShm falls back to the browser track when no native frame arrives', bounded, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame
    const savedProcessor = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrackProcessor')
    t.after(() => {
        if (savedProcessor) Object.defineProperty(globalThis, 'MediaStreamTrackProcessor', savedProcessor)
        else delete globalThis.MediaStreamTrackProcessor
    })

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const readers = [], bitmaps = [], uploads = [], errors = [], frames = []
    globalThis.MediaStreamTrackProcessor = class {
        constructor(options) {
            assert.equal(options.track, track)
            assert.equal(options.maxBufferSize, 4)
            const reader = {
                pending: null, cancels: 0,
                read() { return new Promise((resolve, reject) => { this.pending = { resolve, reject } }) },
                cancel() { this.cancels++; if (this.pending) { const { resolve } = this.pending; this.pending = null; resolve({ done: true }) } return Promise.resolve() },
                releaseLock() {},
            }
            readers.push(reader)
            this.readable = { getReader: () => reader }
        }
    }
    globalThis.createImageBitmap = frame => {
        const bitmap = { width: frame.width, height: frame.height, closes: 0, close() { this.closes++ } }
        bitmaps.push(bitmap)
        return Promise.resolve(bitmap)
    }

    let subscriber = null
    let unsubscribes = 0
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { subscriber = callback; return () => { unsubscribes++ } },
        isCurrent: () => true,
        upload: bitmap => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: error => errors.push(error)
    })

    t.mock.timers.tick(2000)
    await flush()
    assert.equal(readers.length, 1, 'the browser processor must take over the queue')
    assert.equal(unsubscribes, 1, 'the native subscription must be released')
    assert.deepEqual(errors, [], 'a silent native start must fall back instead of failing')

    for (const timestamp of [1000, 2000]) {
        const frame = { timestamp, width: 1920, height: 1080, closes: 0, close() { this.closes++ } }
        frames.push(frame)
        const reader = readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
    }
    owner.consume()
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0], bitmaps[0])

    subscriber({ sequence: 1, presentationTimeUs: 5000, width: 1920, height: 1080, buffer: new ArrayBuffer(8) })
    await flush()
    assert.equal(uploads.length, 1)
    assert.deepEqual(errors, [])
    assert.equal(owner.active, true)

    await owner.stop()
    assert.equal(readers[0].cancels, 1)
})

test('useNativeShm falls back on a same-track restart even though the track keeps an earlier native sequence', bounded, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
        }
        close() {}
    }
    globalThis.VideoFrame = MockVideoFrame
    const savedProcessor = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrackProcessor')
    t.after(() => {
        if (savedProcessor) Object.defineProperty(globalThis, 'MediaStreamTrackProcessor', savedProcessor)
        else delete globalThis.MediaStreamTrackProcessor
    })

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const readers = [], bitmaps = [], uploads = [], errors = []
    globalThis.MediaStreamTrackProcessor = class {
        constructor(options) {
            assert.equal(options.track, track)
            const reader = {
                pending: null, cancels: 0,
                read() { return new Promise((resolve, reject) => { this.pending = { resolve, reject } }) },
                cancel() { this.cancels++; if (this.pending) { const { resolve } = this.pending; this.pending = null; resolve({ done: true }) } return Promise.resolve() },
                releaseLock() {},
            }
            readers.push(reader)
            this.readable = { getReader: () => reader }
        }
    }
    globalThis.createImageBitmap = frame => {
        const bitmap = { width: frame.width, height: frame.height, close() {} }
        bitmaps.push(bitmap)
        return Promise.resolve(bitmap)
    }

    const nativeFrame = (sequence, presentationTimeUs) => ({
        sequence, presentationTimeUs, width: 1920, height: 1080, buffer: new ArrayBuffer(8)
    })

    let deliverNative = null
    let unsubscribes = 0
    const first = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { deliverNative = callback; return () => { unsubscribes++ } },
        isCurrent: () => true,
        upload: bitmap => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: error => errors.push(error)
    })
    deliverNative(nativeFrame(1, 1000))
    deliverNative(nativeFrame(2, 2000))
    first.consume()
    assert.equal(uploads.length, 1)
    await first.stop()

    const second = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { deliverNative = callback; return () => { unsubscribes++ } },
        isCurrent: () => true,
        upload: bitmap => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: error => errors.push(error)
    })
    t.mock.timers.tick(2000)
    await flush()
    assert.equal(readers.length, 1, 'the restart must leave the silent native path')
    assert.equal(unsubscribes, 2)
    assert.deepEqual(errors, [])

    for (const timestamp of [3000, 4000]) {
        const frame = { timestamp, width: 1920, height: 1080, close() {} }
        const reader = readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
    }
    second.consume()
    assert.equal(uploads.length, 2)
    assert.equal(uploads[1], bitmaps[0])
    assert.deepEqual(errors, [])

    await second.stop()
    assert.equal(readers[0].cancels, 1)
})

test('useNativeShm keeps the native path when frames arrive before the startup timeout', bounded, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
        }
        close() {}
    }
    globalThis.VideoFrame = MockVideoFrame
    const savedProcessor = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrackProcessor')
    t.after(() => {
        if (savedProcessor) Object.defineProperty(globalThis, 'MediaStreamTrackProcessor', savedProcessor)
        else delete globalThis.MediaStreamTrackProcessor
    })

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let processorCount = 0
    globalThis.MediaStreamTrackProcessor = class { constructor() { processorCount++ } }
    globalThis.createImageBitmap = () => Promise.resolve({ width: 2, height: 2, close() {} })

    let deliver
    const uploads = [], errors = []
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { deliver = callback; return () => {} },
        isCurrent: () => true,
        upload: frame => { uploads.push(frame.buffer); return { width: frame.width, height: frame.height } },
        onError: error => errors.push(error)
    })
    deliver({ sequence: 1, presentationTimeUs: 1000, width: 2, height: 2, buffer: new ArrayBuffer(8) })
    deliver({ sequence: 2, presentationTimeUs: 2000, width: 2, height: 2, buffer: new ArrayBuffer(8) })
    t.mock.timers.tick(2000)
    await flush()
    assert.equal(processorCount, 0, 'flowing native frames must not trigger the browser fallback')
    owner.consume()
    assert.equal(uploads.length, 1)
    assert.deepEqual(errors, [])
    await owner.stop()
})

test('useNativeShm streams frames via subscriber without MediaStreamTrackProcessor', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    let unsubscribes = 0
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => { unsubscribes++ }
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    assert.ok(subscriber !== null)

    const buf1 = new ArrayBuffer(100)
    const buf2 = new ArrayBuffer(100)
    subscriber({ sequence: 1, presentationTimeUs: 1000, width: 1920, height: 1080, buffer: buf1 })
    subscriber({ sequence: 2, presentationTimeUs: 2000, width: 1920, height: 1080, buffer: buf2 })

    owner.consume()
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].timestamp, 1000)

    owner.consume()
    assert.equal(uploads.length, 2)
    assert.equal(uploads[1].timestamp, 2000)

    await owner.stop()
    assert.equal(unsubscribes, 1)
    assert.equal(uploads[0].closes, 1)
    assert.equal(uploads[1].closes, 1)
})

test('native sequence identifies distinct frames even when presentation times match', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
        }
        close() {}
    }
    globalThis.VideoFrame = MockVideoFrame
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let deliver
    const uploads = [], errors = []
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { deliver = callback; return () => {} },
        isCurrent: () => true,
        upload: frame => { uploads.push(frame.buffer); return { width: frame.width, height: frame.height } },
        onError: error => errors.push(error)
    })
    const frame = (sequence, presentationTimeUs) => ({
        sequence, presentationTimeUs, width: 2, height: 2,
        buffer: Uint8Array.of(sequence).buffer
    })
    deliver(frame(1, 1000))
    deliver(frame(1, 2000)) // Replay: must not replace the first identity.
    deliver(frame(2, 1000)) // New frame: equal timestamp is valid.
    owner.consume()
    await Promise.resolve()
    owner.consume()
    assert.deepEqual(uploads.map(buffer => new Uint8Array(buffer)[0]), [1, 2])
    assert.deepEqual(errors, [])
    await owner.stop()
})

test('native sequence regression fails instead of replaying an older frame', bounded, async () => {
    class MockVideoFrame {
        constructor(_buffer, options) {
            this.width = options.codedWidth
            this.height = options.codedHeight
        }
        close() {}
    }
    globalThis.VideoFrame = MockVideoFrame
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let deliver
    const errors = []
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: callback => { deliver = callback; return () => {} },
        isCurrent: () => true,
        upload: frame => ({ width: frame.width, height: frame.height }),
        onError: error => errors.push(error)
    })
    const frame = sequence => ({ sequence, presentationTimeUs: 1000,
        width: 2, height: 2, buffer: new ArrayBuffer(16) })
    deliver(frame(2))
    deliver(frame(1))
    assert.equal(owner.active, false)
    assert.match(errors[0]?.message || '', /sequence/)
    await owner.stop()
})

test('useNativeShm follows the sequence watermark across a replacement ring and accepts its fresh timestamp', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => {}
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    // The old ring's last frame.
    subscriber({ sequence: 1, presentationTimeUs: 5000, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })
    // Sync's camera restarted: the shell re-bases the new ring onto the
    // delivered sequence, and the fresh ring restarts Sync's capture clock,
    // so the rising sequence carries a lower timestamp. The queue must
    // accept it and follow the new clock instead of failing the camera.
    subscriber({ sequence: 2, presentationTimeUs: 4000, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })
    owner.consume()
    owner.consume()

    assert.equal(errors.length, 0)
    assert.equal(owner.active, true)
    assert.equal(uploads.length, 2)
    assert.equal(uploads[0].timestamp, 5000)
    assert.equal(uploads[1].timestamp, 4000)

    // A non-integer timestamp is still invalid.
    subscriber({ sequence: 3, presentationTimeUs: Number.NaN, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /timestamp/)
    assert.equal(owner.active, false)
    await owner.stop()
})

test('a native unsubscribe that throws on every call stops the queue once', bounded, async () => {
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const errors = []
    let unsubscribes = 0
    const owner = new SyncCameraFrameQueue(track, {
        isCurrent: () => true,
        upload: () => ({ width: 1, height: 1 }),
        onError: error => errors.push(error),
        useNativeShm: true,
        shmSubscriber: () => () => { unsubscribes++; throw new Error('native unsubscribe failed') }
    })

    // Every call throws, so a re-entrant stop would repeat this callback until
    // the stack is gone and would never release the frame owner.
    await owner.stop()

    assert.equal(unsubscribes, 1, 'the failing unsubscribe runs once')
    assert.equal(errors.length, 1, 'the failure is reported once')
    assert.match(errors[0].message, /native unsubscribe failed/)
    assert.equal(owner.active, false)
    assert.equal(owner._shmUnsubscribe, null, 'the dead unsubscribe is cleared')
    assert.equal(owner._watermark.owner, null, 'the frame owner is released')
})
