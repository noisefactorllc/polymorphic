import { test, expect } from '@playwright/test'

// The served engine must coalesce an async-init overlay's texture uploads
// (GAP-126). A progressive overlay effect (filter/fibers) used to hand every
// redraw straight to updateTextureFromSource, so a paused or headless host
// queued one unconsumed full-resolution GPU upload per progress callback and
// the GPU process grew without bound. The engine now keeps at most one pending
// upload per overlay texture, flushes it once per rendered frame and once on
// completion, and drops the pending upload when that render is cancelled.
// These cases pin that behavior on this product's own compile path against the
// served engine bytes the page loads.
const PROGRAM = [
  'search filter, synth',
  '',
  'solid(color: #000000)',
  '.fibers(density: 1, seed: 42)',
  '.write(o0)',
  '',
  'render(o0)',
].join('\n')

const SOLID_PROGRAM = 'search synth\nsolid(color: #000000)\n.write(o0)\nrender(o0)'

const ENGINE_URL = 'https://shaders.noisedeck.app/1/noisemaker-shaders-core.esm.js'
const META_URL = 'https://shaders.noisedeck.app/1/deployment-meta.json'

// The coalescing code first shipped with the async overlay upload work, so the
// served engine must carry its identifiers. The run logs the exact version and
// commit it executed against.
const FIX_MARKERS = ['_pendingAsyncUploads', 'abortFrame', '_offFrameUploadBytes']

// Probe appended to the served engine bytes: it records every
// updateTextureFromSource call with its payload size, counts the pipeline
// frames that pass the compile gate (the only frames that flush pending
// uploads), and captures each fibers asyncInit promise so a test can wait for
// the overlay trace to finish.
const UPLOAD_PROBE = `
;(function () {
  window.__uploadProbe = { uploads: [], frames: 0, fibersDone: [] }
  const __polyUpdate = WebGL2Backend.prototype.updateTextureFromSource
  WebGL2Backend.prototype.updateTextureFromSource = function (texId, source) {
    window.__uploadProbe.uploads.push({
      texId: String(texId),
      bytes: ((source && source.width) || 0) * ((source && source.height) || 0) * 4,
    })
    return __polyUpdate.apply(this, arguments)
  }
  const __polyRender = Pipeline.prototype.render
  Pipeline.prototype.render = function (...args) {
    if (!this.isCompiling) window.__uploadProbe.frames++
    return __polyRender.apply(this, args)
  }
  const __polyStart = Pipeline.prototype._startAsyncInit
  Pipeline.prototype._startAsyncInit = function (nodeId, effectDef) {
    const result = __polyStart.apply(this, arguments)
    if (effectDef && (effectDef.func === 'fibers' || effectDef.name === 'fibers')) {
      const promise = this._asyncInitPromises.get(nodeId)
      if (promise) window.__uploadProbe.fibersDone.push(promise)
    }
    return result
  }
})()`

async function fetchEngine() {
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(ENGINE_URL)
      if (response.ok) return await response.text()
      lastError = new Error(`Engine fetch failed: ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw lastError
}

/**
 * Fetch the served engine, prove it carries the declared coalescing code, log
 * the exact artifact identity, and route the page's engine load to those
 * verified bytes. Every run of these cases therefore executes against one
 * identified engine build.
 * @param {import('@playwright/test').Page} page
 * @param {string} [append=''] - Probe code appended to the verified engine bytes
 */
async function servedEngine(page, append = '') {
  const meta = await (await fetch(META_URL)).json()
  const engine = await fetchEngine()
  for (const marker of FIX_MARKERS) {
    expect(engine.includes(marker), `the served engine must carry the declared fix: ${marker}`).toBe(true)
  }
  console.log(`ENGINE ${JSON.stringify({ version: meta.version, git_hash: meta.git_hash })}`)
  await page.route('**/noisemaker-shaders-core.esm.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: engine + append }))
}

async function boot(page, dsl) {
  await page.goto(`/?dsl=${encodeURIComponent(dsl)}`)
  await page.waitForFunction(
    () =>
      document.getElementById('canvas')?.classList.contains('visible') &&
      window.__poly?.renderer?.isRunning === true,
    null,
    { timeout: 45000 }
  )
}

/** The uploads whose texture is an async overlay, and the frame count. */
function probe(page) {
  return page.evaluate(() => ({
    overlay: window.__uploadProbe.uploads.filter(u => u.texId.includes('overlay')),
    frames: window.__uploadProbe.frames,
  }))
}

async function fibersSettled(page) {
  await page.evaluate(() =>
    Promise.all(window.__uploadProbe.fibersDone.map(p => p.then(() => {}, () => {}))))
}

async function togglePause(page) {
  await page.evaluate(() => document.getElementById('play-pause-btn-menu').click())
  await page.waitForFunction(() => document.getElementById('canvas')?.classList.contains('paused'))
}

test('a paused program absorbs its overlay trace into one pending upload', async ({ page }) => {
  const pageErrors = []
  page.on('pageerror', e => pageErrors.push(e))
  await servedEngine(page, UPLOAD_PROBE)
  await boot(page, PROGRAM)

  // Pause while the fibers overlay is still tracing its four worm layers.
  await togglePause(page)
  const atPause = await probe(page)

  await fibersSettled(page)
  await page.waitForTimeout(500)
  const settled = await probe(page)

  // The overlay must have uploaded at least once (the trace is real), the
  // paused window must not add more than the single completion flush, and the
  // whole session must stay within one upload per rendered frame plus the
  // completion flush. Before the engine fix, every progress callback uploaded
  // immediately, so both bounds overflow on a paused host.
  expect(settled.overlay.length).toBeGreaterThan(0)
  expect(settled.overlay.length - atPause.overlay.length,
    `paused uploads must stay within the completion flush, grew by ${settled.overlay.length - atPause.overlay.length}`)
    .toBeLessThanOrEqual(1)
  expect(settled.overlay.length,
    `overlay uploads (${settled.overlay.length}) must stay within one per rendered frame (${settled.frames}) plus the completion flush`)
    .toBeLessThanOrEqual(settled.frames + 1)
  expect(settled.frames).toBeGreaterThan(0)
  expect(pageErrors, JSON.stringify(pageErrors.map(String))).toEqual([])
})

test('a cancelled overlay trace stops uploading after the swap is accepted', async ({ page }) => {
  const pageErrors = []
  page.on('pageerror', e => pageErrors.push(e))
  await servedEngine(page, UPLOAD_PROBE)
  await boot(page, PROGRAM)

  // Swap to a program with no overlay while the fibers trace is in flight.
  // The hot reload settles, the swap compiles and is accepted, and the old
  // trace's promise resolves cancelled. Acceptance is the current pipeline's
  // compiled source: the running state alone also holds during the old
  // program, so it cannot prove the swap happened.
  await page.evaluate((next) => {
    const editor = document.getElementById('dsl-editor')
    const textarea = editor?.getTextarea?.()
    if (textarea) {
      textarea.focus()
      textarea.value = next
      textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
      return
    }
    if (editor) {
      editor.value = next
      editor.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    }
  }, SOLID_PROGRAM)
  await page.waitForFunction(
    () => {
      const pipeline = window.__poly?.renderer?.canvasRenderer?._pipeline
      const source = pipeline?.graph?.source ?? ''
      return window.__poly?.renderer?.isRunning === true &&
        source.includes('solid(color: #000000)') && !source.includes('fibers')
    },
    null,
    { timeout: 45000 }
  )
  await fibersSettled(page)
  await page.waitForTimeout(500)

  // From acceptance on, the cancelled trace must not upload again: the
  // engine drops its pending uploads instead of flushing them, and the
  // accepted program carries no overlay at all.
  const afterSwap = await probe(page)
  await page.waitForTimeout(600)
  const later = await probe(page)
  expect(later.overlay.length, 'the cancelled trace must not upload after the swap is accepted')
    .toBe(afterSwap.overlay.length)
  expect(await page.evaluate(() => window.__poly.renderer.isRunning)).toBe(true)
  expect(pageErrors, JSON.stringify(pageErrors.map(String))).toEqual([])
})
