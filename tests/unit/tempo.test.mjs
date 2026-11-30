import { test } from 'node:test'
import assert from 'node:assert'
import { computeBarSeconds, DIVIDER_OPTIONS, tempoController } from '../../public/js/ui/tempo.js'

// The visible tempo UI + beat clock now live in the shared handfish <tempo-bar>
// (covered by handfish's own tests). These cover the pure helpers Polymorphic
// still owns and the tempo controller's source logic (which <tempo-bar> does
// not provide — it is the MIDI-follow / manual switch).

test('computeBarSeconds returns one bar (4 beats) of seconds at the given BPM', () => {
    // 120 BPM → 0.5s per beat → 2.0s per bar
    assert.strictEqual(computeBarSeconds(120), 2)
    // 60 BPM → 1s per beat → 4.0s per bar
    assert.strictEqual(computeBarSeconds(60), 4)
})

test('computeBarSeconds multiplies loop duration by the divider', () => {
    // /4 at 120 BPM → bar that's 4× longer (8.0s) → animation runs 4× slower
    assert.strictEqual(computeBarSeconds(120, 4), 8)
    assert.strictEqual(computeBarSeconds(120, 8), 16)
    assert.strictEqual(computeBarSeconds(120, 32), 64)
})

test('computeBarSeconds defaults divider to 1 (no slowdown)', () => {
    assert.strictEqual(computeBarSeconds(120), computeBarSeconds(120, 1))
})

test('DIVIDER_OPTIONS exposes the supported divisors in ascending order', () => {
    assert.deepStrictEqual(DIVIDER_OPTIONS, [1, 2, 4, 8, 16, 32])
})

// --- Tempo controller source logic -----------------------------------------
// The controller owns the manual↔midi source switch (and persistence). We can
// exercise that without a DOM by stubbing localStorage + a minimal scheduler.

function withLocalStorage(fn) {
    const store = new Map()
    const prev = globalThis.localStorage
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
    }
    try { return fn(store) } finally {
        if (prev === undefined) delete globalThis.localStorage
        else globalThis.localStorage = prev
    }
}

test('controller defaults to manual source and reports it', () => {
    withLocalStorage(() => {
        // A minimal scheduler stub: just enough for init() to wire onChange/onDividerChange.
        const scheduler = {
            bpm: 120, divider: 4,
            barSeconds: () => computeBarSeconds(120, 4),
            onChange() {}, onDividerChange() {},
        }
        const tempoBar = { scheduler }
        // No renderer → _applyToRenderer is a no-op; no MIDI is enabled for manual.
        tempoController.init({ tempoBar, renderer: null })
        assert.strictEqual(tempoController.getSource(), 'manual')
        assert.strictEqual(tempoController.getBpm(), 120)
        assert.strictEqual(tempoController.getDivider(), 4)
        assert.strictEqual(tempoController.barSeconds(), 8)
    })
})

test('toggleSource flips manual↔midi and persists the choice', () => {
    withLocalStorage((store) => {
        const scheduler = {
            bpm: 120, divider: 4,
            barSeconds: () => computeBarSeconds(120, 4),
            onChange() {}, onDividerChange() {},
        }
        tempoController.init({ tempoBar: { scheduler }, renderer: null })
        assert.strictEqual(tempoController.getSource(), 'manual')

        let lastSource = null
        tempoController.onSourceChange((s) => { lastSource = s })

        tempoController.toggleSource()
        assert.strictEqual(tempoController.getSource(), 'midi')
        assert.strictEqual(lastSource, 'midi')
        assert.strictEqual(store.get('polymorphic.bpm.source'), 'midi')

        tempoController.toggleSource()
        assert.strictEqual(tempoController.getSource(), 'manual')
        assert.strictEqual(store.get('polymorphic.bpm.source'), 'manual')
    })
})

test('tap is ignored in midi source (clock follows external)', () => {
    withLocalStorage(() => {
        let tapped = 0
        const scheduler = {
            bpm: 120, divider: 4,
            barSeconds: () => computeBarSeconds(120, 4),
            onChange() {}, onDividerChange() {},
        }
        const tempoBar = { scheduler, tap: () => { tapped++ } }
        tempoController.init({ tempoBar, renderer: null })

        tempoController.tap()                 // manual → forwards to the component
        assert.strictEqual(tapped, 1)

        tempoController.setSource('midi')
        tempoController.tap()                 // midi → ignored
        assert.strictEqual(tapped, 1)

        tempoController.setSource('manual')   // restore for any later tests
    })
})

// --- BPM persistence --------------------------------------------------------
// The shared <tempo-bar> persists only the divider, so the controller stores
// the BPM itself (polymorphic.bpm) and restores it at init. These use a
// scheduler stub whose bpm setter mirrors the real BeatScheduler: clamp to the
// component's 20–400 range and fire the change listeners on an actual change.

function bpmSchedulerStub({ bpm = 120, divider = 4 } = {}) {
    const s = {
        divider,
        barSeconds: () => computeBarSeconds(s._bpm, s.divider),
        onDividerChange() {},
        _changeListeners: [],
        onChange(cb) { s._changeListeners.push(cb) },
    }
    Object.defineProperty(s, 'bpm', {
        get: () => s._bpm,
        set: (v) => {
            const n = Number(v)
            if (!Number.isFinite(n) || n <= 0) return
            const clamped = Math.max(20, Math.min(400, n))
            if (clamped === s._bpm) return
            s._bpm = clamped
            for (const cb of s._changeListeners) cb(clamped)
        },
    })
    s._bpm = bpm
    return s
}

test('init restores the persisted BPM in manual source', () => {
    withLocalStorage((store) => {
        store.set('polymorphic.bpm', '96')
        const scheduler = bpmSchedulerStub()
        tempoController.init({ tempoBar: { scheduler }, renderer: null })
        assert.strictEqual(scheduler.bpm, 96)
        assert.strictEqual(tempoController.getBpm(), 96)
        // The restored tempo is live: the renderer's loop is restretched too.
        assert.strictEqual(tempoController.barSeconds(), computeBarSeconds(96, 4))
    })
})

test('init ignores a garbage stored BPM and keeps the boot default', () => {
    withLocalStorage((store) => {
        store.set('polymorphic.bpm', 'not-a-number')
        const scheduler = bpmSchedulerStub()
        tempoController.init({ tempoBar: { scheduler }, renderer: null })
        assert.strictEqual(scheduler.bpm, 120)
    })
})

test('manual BPM changes (edit or tap re-anchor) are persisted', () => {
    withLocalStorage((store) => {
        const scheduler = bpmSchedulerStub()
        tempoController.init({ tempoBar: { scheduler }, renderer: null })
        assert.strictEqual(store.get('polymorphic.bpm'), undefined)

        scheduler.bpm = 96                   // typed into the tempo bar input
        assert.strictEqual(store.get('polymorphic.bpm'), '96')

        scheduler.bpm = 63.5                 // tap tempo can land off-grid
        assert.strictEqual(store.get('polymorphic.bpm'), '63.5')
    })
})

test('init restores nothing and persists nothing while following MIDI', () => {
    withLocalStorage((store) => {
        store.set('polymorphic.bpm.source', 'midi')
        store.set('polymorphic.bpm', '96')
        const scheduler = bpmSchedulerStub()
        tempoController.init({ tempoBar: { scheduler }, renderer: null })
        // The clock re-derives the BPM; the stored manual tempo is not applied.
        assert.strictEqual(scheduler.bpm, 120)

        scheduler.bpm = 150                  // detected from the external clock
        assert.strictEqual(store.get('polymorphic.bpm'), '96')
    })
})

test('switching back to manual re-anchors the current tempo', () => {
    withLocalStorage((store) => {
        const scheduler = bpmSchedulerStub()
        tempoController.init({ tempoBar: { scheduler }, renderer: null })

        scheduler.bpm = 96
        tempoController.setSource('midi')
        scheduler.bpm = 150                  // clock-detected tempo
        assert.strictEqual(store.get('polymorphic.bpm'), '96')

        tempoController.setSource('manual')
        assert.strictEqual(store.get('polymorphic.bpm'), '150')
        assert.strictEqual(scheduler.bpm, 150)
    })
})

// --- Phase offset -----------------------------------------------------------

function phaseSchedulerStub({ bpm = 120, divider = 4 } = {}) {
    const s = bpmSchedulerStub({ bpm, divider })
    s._phaseOffset = 0
    s._phaseListeners = []
    Object.defineProperty(s, 'phaseOffset', { get: () => s._phaseOffset })
    s.onPhaseChange = (cb) => { s._phaseListeners.push(cb) }
    s.setPhaseOffset = (fraction) => {
        const n = Number(fraction)
        if (!Number.isFinite(n)) return
        s._phaseOffset = Math.max(0, Math.min(1, n))
        for (const cb of s._phaseListeners) cb(s._phaseOffset, { reset: false })
    }
    s.resetPhase = () => {
        s._phaseOffset = 0
        for (const cb of s._phaseListeners) cb(0, { reset: true })
    }
    return s
}

function fakeRenderer({ isRunning = true } = {}) {
    const rendered = []
    const inner = {
        _loopDuration: 10,
        _loopStartTime: 10_000,
        get loopDuration() { return this._loopDuration },
        isRunning,
        lastTime: 0,
        setLoopDuration(d) {
            this._loopDuration = d
            this._loopStartTime = 10_000
        },
        render(t) {
            this.lastTime = t
            rendered.push(t)
        },
        normalizedTimeAt(nowMs) {
            const elapsedSeconds = (nowMs - this._loopStartTime) / 1000
            return (elapsedSeconds % this._loopDuration) / this._loopDuration
        },
    }
    return { inner, rendered }
}

test('phase slider offsets renderer normalized time across 0..1 with endpoint wrap and zero drift', () => {
    withLocalStorage(() => {
        const scheduler = phaseSchedulerStub({ bpm: 120, divider: 4 }) // 8s bar
        const renderer = fakeRenderer({ isRunning: true })
        tempoController.init({ tempoBar: { scheduler }, renderer })

        // Base time at t = 11_000ms (1s into an 8s loop) -> 0.125
        const tFixed = 11_000
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.125) < 1e-9)

        scheduler.setPhaseOffset(0.25)
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.375) < 1e-9)

        scheduler.setPhaseOffset(0.5)
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.625) < 1e-9)

        scheduler.setPhaseOffset(0.9)
        // Wrap past 1.0: (0.125 + 0.9) % 1 === 0.025
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.025) < 1e-9)

        scheduler.setPhaseOffset(1)
        // Endpoint 1.0 wraps to the exact same phase as 0.0
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.125) < 1e-9)

        // Reversible scrub back to 0 leaves the anchor untouched
        scheduler.setPhaseOffset(0)
        assert.strictEqual(renderer.inner._loopStartTime, 10_000)
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(tFixed) - 0.125) < 1e-9)
    })
})

test('BPM change preserves the active phase offset on the new loop duration', () => {
    withLocalStorage(() => {
        const scheduler = phaseSchedulerStub({ bpm: 120, divider: 4 }) // 8s
        const renderer = fakeRenderer({ isRunning: true })
        tempoController.init({ tempoBar: { scheduler }, renderer })

        scheduler.setPhaseOffset(0.5)
        scheduler.bpm = 60 // 16s bar -> 0.5 phase = 8000ms offset from anchor 10_000
        assert.strictEqual(renderer.inner.loopDuration, 16)
        assert.strictEqual(renderer.inner._loopStartTime, 2_000)
        assert.ok(Math.abs(renderer.inner.normalizedTimeAt(10_000) - 0.5) < 1e-9)
    })
})

test('resetPhase zeroes phase and re-anchors loop start, and paused scrub renders immediately', () => {
    withLocalStorage(() => {
        const scheduler = phaseSchedulerStub({ bpm: 120, divider: 4 })
        const renderer = fakeRenderer({ isRunning: false })
        renderer.inner.lastTime = 0.2
        tempoController.init({ tempoBar: { scheduler }, renderer })
        // init() does not invoke render() before a program compiles
        assert.strictEqual(renderer.rendered.length, 0)

        scheduler.setPhaseOffset(0.5)
        assert.strictEqual(renderer.rendered.length, 1)
        assert.ok(Math.abs(renderer.rendered[0] - 0.7) < 1e-9)

        scheduler.setPhaseOffset(0.9)
        assert.strictEqual(renderer.rendered.length, 2)
        assert.ok(Math.abs(renderer.rendered[1] - 0.1) < 1e-9)

        scheduler.setPhaseOffset(1)
        assert.strictEqual(renderer.rendered.length, 3)
        assert.ok(Math.abs(renderer.rendered[2] - 0.2) < 1e-9)

        scheduler.resetPhase()
        assert.strictEqual(tempoController.getPhase(), 0)
        assert.strictEqual(renderer.rendered.length, 4)
        assert.strictEqual(renderer.rendered[3], 0)
    })
})

test('rapid paused phase moves preserve base time across async render() calls', async () => {
    await withLocalStorage(async () => {
        const scheduler = phaseSchedulerStub({ bpm: 120, divider: 4 })
        const scheduled = []
        const inner = {
            _loopDuration: 8,
            _loopStartTime: 10_000,
            get loopDuration() { return this._loopDuration },
            isRunning: false,
            lastTime: 0.2,
            setLoopDuration(d) {
                this._loopDuration = d
                this._loopStartTime = 10_000
            },
            render(t) {
                scheduled.push(t)
                return Promise.resolve().then(() => {
                    this.lastTime = t
                })
            },
        }
        tempoController.init({ tempoBar: { scheduler }, renderer: { inner } })

        // Issue two rapid phase moves before the first async render commits lastTime
        scheduler.setPhaseOffset(0.25)
        scheduler.setPhaseOffset(0.5)
        await new Promise((r) => setTimeout(r, 0))

        assert.strictEqual(scheduled.length, 2)
        assert.ok(Math.abs(scheduled[0] - 0.45) < 1e-9)
        assert.ok(Math.abs(scheduled[1] - 0.7) < 1e-9)
        assert.ok(Math.abs(inner.lastTime - 0.7) < 1e-9)

        // Coalesce multiple in-flight moves to the latest target (0.2 + 0.9 => 0.1)
        scheduler.setPhaseOffset(0.6)
        scheduler.setPhaseOffset(0.75)
        scheduler.setPhaseOffset(0.9)
        await new Promise((r) => setTimeout(r, 0))

        assert.strictEqual(scheduled.length, 4) // 0.8 in-flight, then coalesced final 0.1
        assert.ok(Math.abs(scheduled[2] - 0.8) < 1e-9)
        assert.ok(Math.abs(scheduled[3] - 0.1) < 1e-9)
        assert.ok(Math.abs(inner.lastTime - 0.1) < 1e-9)

        // External pause position change after resuming resets the paused base time
        inner.lastTime = 0.65
        scheduler.setPhaseOffset(0.5) // base = (0.65 - 0.9) mod 1 = 0.75 -> target = (0.75 + 0.5) mod 1 = 0.25
        await new Promise((r) => setTimeout(r, 0))
        assert.ok(Math.abs(inner.lastTime - 0.25) < 1e-9)
    })
})

test('BPM and divider changes during an in-flight paused async render preserve phase base and pending target', async () => {
    await withLocalStorage(async () => {
        const scheduler = phaseSchedulerStub({ bpm: 120, divider: 4 })
        const dividerListeners = []
        scheduler.onDividerChange = (cb) => { dividerListeners.push(cb) }
        const setDivider = (d) => {
            scheduler.divider = d
            for (const cb of dividerListeners) cb(d)
        }
        const scheduled = []
        const resolvers = []
        const inner = {
            _loopDuration: 8,
            _loopStartTime: 10_000,
            get loopDuration() { return this._loopDuration },
            isRunning: false,
            lastTime: 0.2,
            setLoopDuration(d) {
                this._loopDuration = d
                this._loopStartTime = 10_000
            },
            render(t) {
                scheduled.push(t)
                return new Promise((resolve) => {
                    resolvers.push(() => {
                        this.lastTime = t
                        resolve()
                    })
                })
            },
        }
        tempoController.init({ tempoBar: { scheduler }, renderer: { inner } })

        // First phase move starts an in-flight async render of 0.45 from base 0.2
        scheduler.setPhaseOffset(0.25)
        assert.strictEqual(scheduled.length, 1)
        assert.ok(Math.abs(scheduled[0] - 0.45) < 1e-9)

        // Interleave BPM and divider changes before the first render resolves
        scheduler.bpm = 60
        setDivider(8)

        // Second phase move before resolution must still use base 0.2 -> target 0.7
        scheduler.setPhaseOffset(0.5)
        resolvers.shift()()
        await new Promise((r) => setTimeout(r, 0))
        assert.strictEqual(scheduled.length, 2)
        assert.ok(Math.abs(scheduled[1] - 0.7) < 1e-9)

        // Interleave another BPM change while the second render is in flight and a third is queued
        scheduler.setPhaseOffset(0.9) // base 0.2 + 0.9 => 0.1 queued as pending
        scheduler.bpm = 90
        resolvers.shift()()
        await new Promise((r) => setTimeout(r, 0))
        assert.strictEqual(scheduled.length, 3)
        assert.ok(Math.abs(scheduled[2] - 0.1) < 1e-9)

        resolvers.shift()()
        await new Promise((r) => setTimeout(r, 0))
        assert.ok(Math.abs(inner.lastTime - 0.1) < 1e-9)
    })
})
