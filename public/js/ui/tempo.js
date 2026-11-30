/**
 * Tempo Controller (handfish <tempo-bar> integration)
 *
 * The visible tempo UI + beat clock + tap-tempo + divider + phase now live in
 * the shared handfish <tempo-bar> component (and its BeatScheduler). This thin
 * controller keeps the two responsibilities that are specific to Polymorphic
 * and that <tempo-bar> deliberately does NOT own:
 *
 *   1. Renderer sync — the renderer's loopDuration is driven from the
 *      scheduler's barSeconds() so osc(speed: 1) cycles once per bar. We
 *      re-apply on every BPM change, divider change, and at init.
 *
 *   2. MIDI clock follow — <tempo-bar>/BeatScheduler is manual-only. Polymorphic
 *      can FOLLOW an external MIDI clock: in 'midi' source we feed the detected
 *      BPM into the scheduler and mirror transport (Start/Stop/Continue) onto
 *      the renderer. The 'manual'/'midi' source preference persists exactly as
 *      before (polymorphic.bpm.source).
 *
 *   3. BPM persistence — the shared component persists only the divider (its
 *      storage-key contract), so the controller persists the BPM itself under
 *      polymorphic.bpm: written whenever the scheduler reports a BPM change in
 *      manual mode, and applied at init (before the first scheduled frame) so
 *      a reload restores the tempo the user left. While following an external
 *      MIDI clock the BPM is re-derived from the clock, so nothing is stored
 *      or restored.
 *
 * The default loop duration is "one bar at the current BPM, where one bar is
 * four beats", stretched by the user-selected divider:
 *   120 BPM, /1 → 2.0s loopDuration → osc(speed: 1) cycles once per bar.
 *
 * Note: the <tempo-bar> is configured (in embed.js) with min-bpm/max-bpm = 20/400,
 * matching polymorphic's historical range; the BeatScheduler clamps to that.
 */

import { MidiClock } from './midiClock.js'

const SOURCE_STORAGE_KEY = 'polymorphic.bpm.source'
const BPM_STORAGE_KEY = 'polymorphic.bpm'

// Re-exported from the component's contract so unit tests and any callers have
// a single source of truth. One bar = four beats, scaled by an integer divider.
export const DIVIDER_OPTIONS = [1, 2, 4, 8, 16, 32]

/**
 * Pure helper for the bar-seconds calculation (mirrors BeatScheduler). One bar
 * = four beats at the given BPM, scaled by an integer divider so users can slow
 * animations to a fraction of standard tempo. Kept pure so it can be
 * unit-tested without a DOM / the component.
 */
export function computeBarSeconds(bpm, divider = 1) {
    return (60 / bpm) * 4 * divider
}

class TempoController {
    constructor() {
        this._tempoBar = null
        this._scheduler = null
        this._renderer = null
        this._source = 'manual'   // 'manual' | 'midi'
        this._phaseOffset = 0
        this._loopAnchorMs = null
        this._pausedBaseTime = null
        this._lastPausedRenderedTime = null
        this._pendingPausedTime = null
        this._pausedRenderInFlight = false
        this._midiClock = null
        this._midiStatus = 'no-device'
        this._sourceListeners = []
        this._midiStatusListeners = []
    }

    /**
     * @param {object} opts
     * @param {HTMLElement} opts.tempoBar - the <tempo-bar> element
     * @param {object} opts.renderer - PolymorphicRenderer
     */
    init(opts) {
        this._tempoBar = opts.tempoBar
        this._scheduler = opts.tempoBar?.scheduler || null
        this._renderer = opts.renderer
        this._source = this._loadSource()
        this._phaseOffset = this._clampPhase(this._scheduler?.phaseOffset ?? 0)
        this._loopAnchorMs = null
        this._pausedBaseTime = null
        this._lastPausedRenderedTime = null
        this._pendingPausedTime = null
        this._pausedRenderInFlight = false

        // Restore the persisted BPM before anything else reads the tempo: the
        // shared component starts its scheduler at the boot default (120) on
        // connect, and init runs in the same tick, so no frame is scheduled at
        // the wrong tempo. Manual source only — while following an external
        // MIDI clock the BPM is re-derived from the clock.
        if (this._source === 'manual' && this._scheduler) {
            const stored = this._loadBpm()
            if (stored !== null) this._scheduler.bpm = stored
        }

        // Drive the renderer's loopDuration and phase offset from the
        // scheduler. The component's own beat clock is independent of the
        // renderer, so we wire timing here: BPM and divider changes restretch
        // one bar (preserving the active phase offset), while phase slider /
        // reset changes offset the loop's normalized time across 0..1. BPM
        // changes in manual mode (edit, tap tempo) are also persisted.
        this._applyToRenderer()
        this._scheduler?.onChange((bpm) => {
            this._persistBpm(bpm)
            this._applyToRenderer()
        })
        this._scheduler?.onDividerChange(() => this._applyToRenderer())
        this._scheduler?.onPhaseChange?.((phase, meta) => {
            this._setPhaseOffset(phase, meta)
        })

        // Re-emit source so subscribers can render the initial state.
        for (const cb of this._sourceListeners) cb(this._source)
        if (this._source === 'midi') this._enableMidi()
    }

    /** Seconds per visible animation cycle at the current BPM × divider. */
    barSeconds() {
        return this._scheduler ? this._scheduler.barSeconds() : computeBarSeconds(120, 4)
    }

    getBpm() { return this._scheduler ? this._scheduler.bpm : 120 }
    getDivider() { return this._scheduler ? this._scheduler.divider : 4 }
    getPhase() { return this._phaseOffset }
    getSource() { return this._source }
    getMidiStatus() { return this._midiStatus }

    onSourceChange(cb) { this._sourceListeners.push(cb) }
    onMidiStatusChange(cb) { this._midiStatusListeners.push(cb) }

    /**
     * Tap tempo. Only meaningful in manual source — in MIDI mode the BPM
     * follows the external clock, so taps are ignored (matching the old
     * BpmClock.tap() guard).
     */
    tap() {
        if (this._source !== 'manual') return
        this._tempoBar?.tap()
    }

    /**
     * Switch the clock source. 'manual' uses the component's tap/edit; 'midi'
     * subscribes to incoming MIDI clock + transport messages and feeds the
     * detected BPM into the scheduler.
     */
    setSource(source) {
        if (source !== 'manual' && source !== 'midi') return
        if (this._source === source) return
        this._source = source
        this._saveSource(source)
        if (source === 'midi') this._enableMidi()
        else {
            this._disableMidi()
            // Back in manual: the current tempo (e.g. the last clock-detected
            // BPM) becomes the user's editable tempo again, so anchor it.
            if (this._scheduler) this._persistBpm(this._scheduler.bpm)
        }
        for (const cb of this._sourceListeners) cb(this._source)
    }

    /** Toggle source between 'manual' and 'midi'. */
    toggleSource() {
        this.setSource(this._source === 'manual' ? 'midi' : 'manual')
    }

    _clampPhase(phase) {
        const n = Number(phase)
        if (!Number.isFinite(n)) return 0
        return Math.max(0, Math.min(1, n))
    }

    _wrappedPhase(phase) {
        const clamped = this._clampPhase(phase)
        return clamped === 1 ? 0 : clamped
    }

    _setPhaseOffset(phase, meta = {}) {
        const n = Number(phase)
        if (!Number.isFinite(n)) return
        const prevWrapped = this._wrappedPhase(this._phaseOffset)
        this._phaseOffset = Math.max(0, Math.min(1, n))
        this._applyPhaseToRenderer({ reset: Boolean(meta?.reset), prevWrapped, renderIfPaused: true })
    }

    _applyToRenderer() {
        const inner = this._renderer?.inner
        if (inner?.setLoopDuration) {
            inner.setLoopDuration(this.barSeconds())
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
            this._loopAnchorMs = Number.isFinite(inner._loopStartTime) ? inner._loopStartTime : now
            this._pausedBaseTime = null
            this._lastPausedRenderedTime = null
            this._pendingPausedTime = null
            this._applyPhaseToRenderer({ renderIfPaused: false })
        }
    }

    _applyPhaseToRenderer({ reset = false, prevWrapped = null, renderIfPaused = false } = {}) {
        const inner = this._renderer?.inner
        if (!inner) return
        const duration = Number.isFinite(inner.loopDuration) && inner.loopDuration > 0
            ? inner.loopDuration
            : this.barSeconds()
        if (!Number.isFinite(duration) || duration <= 0) return

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        if (reset || !Number.isFinite(this._loopAnchorMs)) {
            this._loopAnchorMs = !reset && Number.isFinite(inner._loopStartTime)
                ? inner._loopStartTime
                : now
        }

        const nextWrapped = this._wrappedPhase(this._phaseOffset)
        inner._loopStartTime = this._loopAnchorMs - (nextWrapped * duration * 1000)

        if (inner.isRunning !== false) {
            this._pausedBaseTime = null
            this._lastPausedRenderedTime = null
            this._pendingPausedTime = null
            return
        }

        if (renderIfPaused && typeof inner.render === 'function') {
            let targetTime
            if (reset) {
                this._pausedBaseTime = 0
                targetTime = 0
            } else {
                const externalAdvance = !this._pausedRenderInFlight &&
                    this._lastPausedRenderedTime !== null &&
                    Number.isFinite(inner.lastTime) &&
                    Math.abs(inner.lastTime - this._lastPausedRenderedTime) > 1e-9
                if (this._pausedBaseTime === null || externalAdvance) {
                    if (prevWrapped !== null && Number.isFinite(inner.lastTime)) {
                        this._pausedBaseTime = ((inner.lastTime - prevWrapped) % 1 + 1) % 1
                    } else {
                        const elapsed = Math.max(0, (now - this._loopAnchorMs) / 1000)
                        this._pausedBaseTime = (elapsed % duration) / duration
                    }
                }
                targetTime = (this._pausedBaseTime + nextWrapped) % 1
            }
            this._schedulePausedRender(inner, targetTime)
        }
    }

    _schedulePausedRender(inner, targetTime) {
        this._pendingPausedTime = targetTime
        if (this._pausedRenderInFlight) return
        this._drainPausedRender(inner)
    }

    _drainPausedRender(inner) {
        if (this._pendingPausedTime === null) return
        if (this._renderer?.inner !== inner || inner.isRunning !== false) {
            this._pendingPausedTime = null
            return
        }
        const time = this._pendingPausedTime
        this._pendingPausedTime = null
        let result
        try {
            result = inner.render(time)
        } catch {
            return
        }
        if (result && typeof result.then === 'function') {
            this._pausedRenderInFlight = true
            result.then(
                () => {
                    if (this._renderer?.inner !== inner) return
                    this._pausedRenderInFlight = false
                    this._lastPausedRenderedTime = time
                    this._drainPausedRender(inner)
                },
                () => {
                    if (this._renderer?.inner !== inner) return
                    this._pausedRenderInFlight = false
                    this._drainPausedRender(inner)
                }
            )
        } else {
            this._lastPausedRenderedTime = time
        }
    }

    _enableMidi() {
        if (!this._midiClock) {
            this._midiClock = new MidiClock()
            this._midiClock.onBpm(bpm => {
                // Feed the detected clock BPM into the scheduler (clamped to the
                // configured 20–400). The component reflects it via onChange.
                if (this._source === 'midi' && this._scheduler) this._scheduler.bpm = bpm
            })
            this._midiClock.onTransport(kind => {
                if (this._source !== 'midi') return
                this._handleTransport(kind)
            })
            this._midiClock.onStatusChange(status => {
                this._midiStatus = status
                for (const cb of this._midiStatusListeners) cb(status)
            })
        }
        this._midiClock.enable().then(result => {
            if (result === 'denied') {
                this._midiStatus = 'denied'
                for (const cb of this._midiStatusListeners) cb('denied')
            }
        })
    }

    _disableMidi() {
        // Keep the MidiClock instance for fast re-enable; just release inputs.
        this._midiClock?.disable()
        this._midiStatus = 'no-device'
        for (const cb of this._midiStatusListeners) cb('no-device')
        // If the renderer was paused by a Stop message, resume it.
        const inner = this._renderer?.inner
        if (inner && !inner.isRunning) inner.start?.()
    }

    _handleTransport(kind) {
        const inner = this._renderer?.inner
        if (!inner) return
        if (kind === 'start') {
            this._applyToRenderer()
            if (!inner.isRunning) inner.start?.()
        } else if (kind === 'continue') {
            if (!inner.isRunning) inner.start?.()
        } else if (kind === 'stop') {
            inner.stop?.()
        }
    }

    _loadSource() {
        try {
            const v = localStorage.getItem(SOURCE_STORAGE_KEY)
            return v === 'midi' ? 'midi' : 'manual'
        } catch { return 'manual' }
    }

    _saveSource(source) {
        try { localStorage.setItem(SOURCE_STORAGE_KEY, source) } catch { /* ignore */ }
    }

    /**
     * Manual-mode BPM persistence. Called on every scheduler BPM change while
     * the source is manual (input edit, tap tempo); MIDI-clock changes are
     * skipped so the stored value keeps describing the last manual tempo.
     */
    _persistBpm(bpm) {
        if (this._source !== 'manual') return
        const n = Number(bpm)
        if (!Number.isFinite(n) || n <= 0) return
        this._saveBpm(n)
    }

    _loadBpm() {
        try {
            const n = Number(localStorage.getItem(BPM_STORAGE_KEY))
            return Number.isFinite(n) && n > 0 ? n : null
        } catch { return null }
    }

    _saveBpm(bpm) {
        try { localStorage.setItem(BPM_STORAGE_KEY, String(bpm)) } catch { /* ignore */ }
    }
}

export const tempoController = new TempoController()
