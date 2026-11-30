import { test, expect } from '@playwright/test'
import { installHandfishLocal } from './handfishLocal.js'

installHandfishLocal(test)

// A deterministic sketch so boot doesn't depend on the random-gallery network
// fetch — keeps the test focused on the tempo-bar wiring. This mirrors the
// app's bundled DEFAULT_DSL, which is guaranteed to compile.
const SKETCH = [
  'search synth, filter',
  '',
  'perlin(scale: 75, octaves: 2)',
  '  .adjust(',
  '    mode: hsv,',
  '    rotation: 120,',
  '    hueRange: 40',
  '  )',
  '  .write(o0)',
  '',
  'render(o0)',
].join('\n')
const PAGE_URL = `/?dsl=${encodeURIComponent(SKETCH)}`

/** Wait until the app's debug surface and the mounted <tempo-bar> are ready.
 *  Generous timeout: boot compiles a real WebGL shader and fetches handfish, so
 *  cold/loaded machines need headroom. */
async function waitForApp(page) {
  await page.waitForFunction(() => !!(window.__poly && document.getElementById('tempo-bar')?.scheduler), null, { timeout: 30000 })
}

test('polymorphic boots with <tempo-bar> and no page/console errors', async ({ page }) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`) })

  await page.goto(PAGE_URL)
  await waitForApp(page)

  // The shared component and all its sub-controls are present.
  const bar = page.locator('#tempo-bar')
  await expect(bar).toHaveCount(1)
  await expect(bar.locator('.tempo-bar__tap')).toHaveCount(1)
  await expect(bar.locator('.tempo-bar__bpm')).toHaveCount(1)
  await expect(bar.locator('.tempo-bar__divider')).toHaveCount(1)
  await expect(bar.locator('.tempo-bar__beat')).toHaveCount(4)
  await expect(bar.locator('.tempo-bar__reset')).toHaveCount(1)
  await expect(bar.locator('.tempo-bar__phase-slider')).toHaveCount(1)

  // storage-key wired to Polymorphic's existing divider key.
  await expect(bar).toHaveAttribute('storage-key', 'polymorphic.bpm.divider')

  await page.waitForTimeout(400) // let fonts / MIDI init / first frames settle
  expect(errors, errors.join('\n')).toEqual([])

  await page.screenshot({ path: 'test-results/polymorphic-tempo.png' })
})

test('tempo-bar scheduler drives the renderer loopDuration (barSeconds)', async ({ page }) => {
  await page.goto(PAGE_URL)
  await waitForApp(page)

  // Spy on the inner renderer's setLoopDuration so we can prove the controller
  // re-applies barSeconds() when the BPM changes. Then drive a BPM change.
  const result = await page.evaluate(() => {
    const inner = window.__poly.renderer.inner
    const calls = []
    const orig = inner.setLoopDuration.bind(inner)
    inner.setLoopDuration = (v) => { calls.push(v); return orig(v) }

    const bar = document.getElementById('tempo-bar')
    bar.scheduler.bpm = 60            // /4 → one bar = (60/60)*4*4 = 16s
    const expected = bar.scheduler.barSeconds()
    return { expected, last: calls[calls.length - 1], count: calls.length }
  })

  expect(result.count).toBeGreaterThan(0)
  expect(result.expected).toBeCloseTo(16, 5)
  expect(result.last).toBeCloseTo(result.expected, 5)
})

test('tempo-bar emits beat events (live beat clock)', async ({ page }) => {
  await page.goto(PAGE_URL)
  await waitForApp(page)

  const sawBeat = await page.evaluate(() => new Promise((resolve) => {
    const bar = document.getElementById('tempo-bar')
    // Push BPM high so a beat lands quickly within the timeout window.
    bar.scheduler.bpm = 240
    bar.scheduler.resetPhase()
    const t = setTimeout(() => resolve(false), 4000)
    bar.addEventListener('beat', () => { clearTimeout(t); resolve(true) }, { once: true })
  }))
  expect(sawBeat).toBe(true)
})

test('divider persists via the storage-key (localStorage)', async ({ page }) => {
  // Seed the persisted divider before the app reads it on boot.
  await page.addInitScript(() => {
    try { localStorage.setItem('polymorphic.bpm.divider', '8') } catch { /* ignore */ }
  })
  await page.goto(PAGE_URL)
  await waitForApp(page)

  const divider = await page.evaluate(() => document.getElementById('tempo-bar').scheduler.divider)
  expect(divider).toBe(8)
})

test('BPM persists across a reload (localStorage)', async ({ page }) => {
  await page.goto(PAGE_URL)
  await waitForApp(page)

  // Change the BPM through the real tempo-bar input (the component applies it
  // on input/change and the controller persists it in manual source).
  const bpmInput = page.locator('#tempo-bar .tempo-bar__bpm')
  await bpmInput.fill('96')
  await bpmInput.blur()

  const before = await page.evaluate(() => document.getElementById('tempo-bar').scheduler.bpm)
  expect(before).toBe(96)

  // Reload: the restored tempo must equal the one the user left.
  await page.reload()
  await waitForApp(page)

  const after = await page.evaluate(() => document.getElementById('tempo-bar').scheduler.bpm)
  expect(after).toBe(before)
  const stored = await page.evaluate(() => localStorage.getItem('polymorphic.bpm'))
  expect(Number(stored)).toBe(before)
})

test('T key routes to tap tempo (manual source) and is gated by editor focus', async ({ page }) => {
  await page.goto(PAGE_URL)
  await waitForApp(page)

  // Count taps the component actually registers (precise BPM math is the
  // component's own concern). This verifies the embed.js T-key handler →
  // tempoController.tap() → scheduler.tap() path, and its editor-focus gate.
  await page.evaluate(() => {
    document.activeElement?.blur?.()
    const sch = document.getElementById('tempo-bar').scheduler
    window.__tapCount = 0
    sch.onTap(() => { window.__tapCount++ })
  })

  // With nothing focused (manual source), the document-level T handler taps.
  // Dispatch directly on document so this test targets the app listener instead
  // of browser focus/key-repeat timing under parallel shader boot load.
  await page.evaluate(() => {
    document.activeElement?.blur?.()
    for (let i = 0; i < 2; i++) {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 't',
        code: 'KeyT',
        bubbles: true,
      }))
    }
  })
  const afterUnfocused = await page.evaluate(() => window.__tapCount)
  expect(afterUnfocused).toBeGreaterThanOrEqual(2)

  // With the DSL editor focused, the T key must NOT tap (it types instead) —
  // the count must not advance.
  await page.evaluate(() => {
    document.getElementById('dsl-editor')?.getTextarea?.()?.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 't',
      code: 'KeyT',
      bubbles: true,
    }))
  })
  expect(await page.evaluate(() => window.__tapCount)).toBe(afterUnfocused)
})

test('scheduler computes BPM from tap intervals (deterministic timestamps)', async ({ page }) => {
  await page.goto(PAGE_URL)
  await waitForApp(page)

  // Drive the component's scheduler.tap(now) with explicit timestamps so the
  // inter-tap interval is exact (500ms → 120 BPM), independent of render load.
  const bpm = await page.evaluate(() => {
    const sch = document.getElementById('tempo-bar').scheduler
    let t = 1000
    for (let i = 0; i < 5; i++) { sch.tap(t); t += 500 }
    return sch.bpm
  })
  expect(bpm).toBeCloseTo(120, 1)
})

test('phase slider offsets time across 0..1 and shifts rendered pixels on curated visualize:UQMtLA', async ({ page }) => {
  await page.goto('/?curated=visualize%3AUQMtLA')
  await waitForApp(page)
  await page.waitForFunction(() => (window.__poly?.renderer?.inner?._frameCount || 0) >= 2, null, { timeout: 30000 })

  const result = await page.evaluate(async () => {
    const bar = document.getElementById('tempo-bar')
    const inner = window.__poly.renderer.inner
    const canvas = window.__poly.renderer.canvas
    const sliderHost = bar.querySelector('.tempo-bar__phase-slider')
    const range = sliderHost.querySelector('input.slider')

    // Keep the running loop paused while sampling the exact _renderLoop clock
    // formula at a fixed timestamp tFixed across real slider inputs.
    inner.stop()
    bar.scheduler.bpm = 120
    bar.scheduler.divider = 4 // 8s bar
    const anchorStart = inner._loopStartTime
    const duration = inner.loopDuration
    const tFixed = anchorStart + 1000 // base normalizedTime = 1 / 8 = 0.125

    const drivePhase = async (value) => {
      range.value = String(value)
      range.dispatchEvent(new Event('input', { bubbles: true }))
      const elapsed = (tFixed - inner._loopStartTime) / 1000
      const normalizedTime = (elapsed % duration) / duration
      await inner.render(normalizedTime)
      return {
        sliderValue: Number(sliderHost.value),
        barPhase: bar.phase,
        normalizedTime,
        loopStartDeltaMs: Math.round(anchorStart - inner._loopStartTime),
        png: canvas.toDataURL('image/png'),
      }
    }

    const p0 = await drivePhase(0)
    const p25 = await drivePhase(0.25)
    const p50 = await drivePhase(0.5)
    const p75 = await drivePhase(0.75)
    const p90 = await drivePhase(0.9)
    const p100 = await drivePhase(1)

    const beforeResetStart = inner._loopStartTime
    bar.querySelector('.tempo-bar__reset').click()
    const afterReset = {
      sliderValue: Number(sliderHost.value),
      barPhase: bar.phase,
      reanchored: inner._loopStartTime >= beforeResetStart,
    }

    return {
      dslIncludesOsc: (window.__poly.renderer._currentDsl || '').includes('osc(type: oscKind.saw)'),
      p0: { sliderValue: p0.sliderValue, barPhase: p0.barPhase, normalizedTime: p0.normalizedTime, loopStartDeltaMs: p0.loopStartDeltaMs },
      p25: { sliderValue: p25.sliderValue, barPhase: p25.barPhase, normalizedTime: p25.normalizedTime, loopStartDeltaMs: p25.loopStartDeltaMs, sameAsP0: p25.png === p0.png },
      p50: { sliderValue: p50.sliderValue, barPhase: p50.barPhase, normalizedTime: p50.normalizedTime, loopStartDeltaMs: p50.loopStartDeltaMs, sameAsP0: p50.png === p0.png, sameAsP25: p50.png === p25.png },
      p75: { sliderValue: p75.sliderValue, barPhase: p75.barPhase, normalizedTime: p75.normalizedTime, loopStartDeltaMs: p75.loopStartDeltaMs, sameAsP0: p75.png === p0.png },
      p90: { sliderValue: p90.sliderValue, barPhase: p90.barPhase, normalizedTime: p90.normalizedTime, loopStartDeltaMs: p90.loopStartDeltaMs, sameAsP0: p90.png === p0.png },
      p100: { sliderValue: p100.sliderValue, barPhase: p100.barPhase, normalizedTime: p100.normalizedTime, loopStartDeltaMs: p100.loopStartDeltaMs },
      afterReset,
    }
  })

  expect(result.dslIncludesOsc).toBe(true)
  expect(result.p0).toMatchObject({ sliderValue: 0, barPhase: 0, loopStartDeltaMs: 0 })
  expect(result.p0.normalizedTime).toBeCloseTo(0.125, 5)
  expect(result.p25.normalizedTime).toBeCloseTo(0.375, 5)
  expect(result.p25.loopStartDeltaMs).toBe(2000)
  expect(result.p50.normalizedTime).toBeCloseTo(0.625, 5)
  expect(result.p50.loopStartDeltaMs).toBe(4000)
  expect(result.p75.normalizedTime).toBeCloseTo(0.875, 5)
  expect(result.p75.loopStartDeltaMs).toBe(6000)
  expect(result.p90.normalizedTime).toBeCloseTo(0.025, 5)
  expect(result.p90.loopStartDeltaMs).toBe(7200)
  expect(result.p100).toMatchObject({ sliderValue: 1, barPhase: 1, loopStartDeltaMs: 0 })
  expect(result.p100.normalizedTime).toBeCloseTo(0.125, 5)
  expect(result.p25.sameAsP0).toBe(false)
  expect(result.p50.sameAsP0).toBe(false)
  expect(result.p50.sameAsP25).toBe(false)
  expect(result.p75.sameAsP0).toBe(false)
  expect(result.p90.sameAsP0).toBe(false)
  expect(result.afterReset).toEqual({ sliderValue: 0, barPhase: 0, reanchored: true })
})

test('phase slider produces distinct rendered pixels across 0..1 and identical pixels at 0 and 1 wrap', async ({ page }) => {
  const STATELESS_OSC_DSL = [
    'search synth, filter',
    '',
    'let sweep = osc(type: oscKind.saw, min: 0, max: 360)',
    'perlin(scale: 40, octaves: 2)',
    '  .adjust(mode: hsv, rotation: sweep, hueRange: 100)',
    '  .write(o0)',
    '',
    'render(o0)',
  ].join('\n')
  await page.goto(`/?dsl=${encodeURIComponent(STATELESS_OSC_DSL)}`)
  await waitForApp(page)
  await page.waitForFunction(() => (window.__poly?.renderer?.inner?._frameCount || 0) >= 2, null, { timeout: 30000 })

  const res = await page.evaluate(async () => {
    const bar = document.getElementById('tempo-bar')
    const inner = window.__poly.renderer.inner
    const canvas = window.__poly.renderer.canvas
    const range = bar.querySelector('.tempo-bar__phase-slider input.slider')

    // Pause at a deterministic base frame (t = 0.2) and scrub the real slider;
    // paused scrubbing renders immediately on each input event without calling render() manually.
    inner.stop()
    await inner.render(0.2)

    const scrub = async (v) => {
      range.value = String(v)
      range.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 0))
      return { lastTime: inner.lastTime, png: canvas.toDataURL('image/png') }
    }

    const p0 = await scrub(0)
    const p25 = await scrub(0.25)
    const p50 = await scrub(0.5)
    const p75 = await scrub(0.75)
    const p90 = await scrub(0.9)
    const p100 = await scrub(1)

    return {
      times: [p0.lastTime, p25.lastTime, p50.lastTime, p75.lastTime, p90.lastTime, p100.lastTime],
      p25DiffersFromP0: p25.png !== p0.png,
      p50DiffersFromP0: p50.png !== p0.png,
      p50DiffersFromP25: p50.png !== p25.png,
      p75DiffersFromP50: p75.png !== p50.png,
      p90DiffersFromP0: p90.png !== p0.png,
      p100MatchesP0: p100.png === p0.png,
    }
  })

  expect(res.times[0]).toBeCloseTo(0.2, 5)
  expect(res.times[1]).toBeCloseTo(0.45, 5)
  expect(res.times[2]).toBeCloseTo(0.7, 5)
  expect(res.times[3]).toBeCloseTo(0.95, 5)
  expect(res.times[4]).toBeCloseTo(0.1, 5)
  expect(res.times[5]).toBeCloseTo(0.2, 5)
  expect(res.p25DiffersFromP0).toBe(true)
  expect(res.p50DiffersFromP0).toBe(true)
  expect(res.p50DiffersFromP25).toBe(true)
  expect(res.p75DiffersFromP50).toBe(true)
  expect(res.p90DiffersFromP0).toBe(true)
  expect(res.p100MatchesP0).toBe(true)
})
