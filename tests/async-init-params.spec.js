import { test, expect } from '@playwright/test'

// The served engine must deliver the program's DSL arguments to an effect's
// asyncInit on the first compile (GAP-116). Before the engine fix, the first
// initAsyncEffects() call started asyncInit with no params, so CPU overlays
// such as fibers drew from effect defaults until a later regen. The probe
// appends a recording wrapper for Pipeline.prototype._startAsyncInit to the
// engine module the page loads, so the test observes the exact params the
// engine hands to asyncInit on this product's own compile path.
const PROGRAM = [
  'search filter, synth',
  '',
  'solid(color: #000000)',
  '.fibers(density: 1, seed: 42)',
  '.write(o0)',
  '',
  'render(o0)',
].join('\n')

const PROBE = `
;(function () {
  const calls = []
  window.__polyAsyncInitProbe = calls
  const original = Pipeline.prototype._startAsyncInit
  Pipeline.prototype._startAsyncInit = function (nodeId, effectDef, opts) {
    calls.push({
      nodeId,
      effect: effectDef ? (effectDef.func || effectDef.name) : null,
      params: opts && Object.prototype.hasOwnProperty.call(opts, 'params') ? opts.params : null,
    })
    return original.apply(this, arguments)
  }
})()`

// The engine URL the page loads; the probe rides on the same bytes.
const ENGINE_URL = 'https://shaders.noisedeck.app/1/noisemaker-shaders-core.esm.js'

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

test('the first compile delivers the program\'s DSL arguments to an async-init overlay', async ({ page }) => {
  const engine = await fetchEngine()
  await page.route('**/noisemaker-shaders-core.esm.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: engine + PROBE }))

  await page.goto(`/?dsl=${encodeURIComponent(PROGRAM)}`)
  await page.waitForFunction(
    () =>
      document.getElementById('canvas')?.classList.contains('visible') &&
      window.__poly?.renderer?.isRunning === true,
    null,
    { timeout: 45000 }
  )

  const calls = await page.evaluate(() => window.__polyAsyncInitProbe)
  const fiberCalls = calls.filter(call => call.effect === 'fibers')
  expect(fiberCalls.length).toBeGreaterThan(0)

  // The first fibers call is the initial compile. The engine must pass a
  // params object that carries the program's bound arguments, with the
  // effect's globals defaults for arguments the program does not set.
  const first = fiberCalls[0]
  expect(first.params, 'the initial compile must start asyncInit with params').not.toBeNull()
  expect(first.params.seed).toBe(42)
  expect(first.params.density).toBe(1)
  expect(first.params.alpha).toBe(0.5)
})
