import { test, expect } from '@playwright/test'

// The served engine must reclaim the GPU resources a program swap leaves
// behind (GAP-127). Recompiling a new program on the live renderer used to
// strand the swapped-out graph's programs in the backend, so a live-coding
// session's GPU footprint grew with every distinct program the editor
// compiled. These cases drive this product's own compile path through a
// sequence of distinct programs and hold the backend's program and texture
// counts flat. `tests/program-swap-resource-reclaim.spec.js` registers them
// on the WebGL2 backend and
// `tests/program-swap-resource-reclaim-webgpu.spec.js` on the WebGPU backend.
const EFFECTS = ['solid', 'perlin', 'julia', 'gradient', 'shape', 'osc2d', 'cell', 'pattern']
// A malformed program: the parser refuses it, so the engine must keep the
// accepted program running instead of swapping to a broken candidate.
const BROKEN = 'search synth\nsolid(color: [1, 0, 0'
const ENGINE_URL = 'https://shaders.noisedeck.app/1/noisemaker-shaders-core.esm.js'
const META_URL = 'https://shaders.noisedeck.app/1/deployment-meta.json'
// The declared source range's reclamation code first shipped in v1.5.40, so
// the served engine must state at least that version and carry the fix's
// markers. The run logs the exact version and commit it executed against.
const MIN_ENGINE_VERSION = 1_005_040
const FIX_MARKERS = [
  'pruneReplacedResources',
  'pruneUnreferencedPrograms',
  'Recompilation rollback failed',
]

/**
 * Fetch the served engine, prove it carries the declared source range's
 * reclamation code, log the exact artifact identity, and route the page's
 * engine load to those verified bytes. Every run of these cases therefore
 * executes against one identified engine build.
 * @param {import('@playwright/test').Page} page
 * @param {string} [append=''] - Probe code appended to the verified engine bytes
 * @returns {Promise<string>} The verified engine source text
 */
async function servedEngine(page, append = '') {
  const meta = await (await fetch(META_URL)).json()
  const engine = await fetchEngine()
  for (const marker of FIX_MARKERS) {
    expect(engine.includes(marker), `the served engine must carry the declared fix: ${marker}`).toBe(true)
  }
  const parts = String(meta.version ?? '').split('.').map(Number)
  const stated = parts[0] * 1_000_000 + parts[1] * 1_000 + (parts[2] || 0)
  expect(
    stated,
    `the served engine must state at least v1.5.40, got ${meta.version}`
  ).toBeGreaterThanOrEqual(MIN_ENGINE_VERSION)
  console.log(`ENGINE ${JSON.stringify({ version: meta.version, git_hash: meta.git_hash })}`)
  await page.route('**/noisemaker-shaders-core.esm.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: engine + append }))
  return engine
}

// Probe appended to the served engine: it records every recreateTextures
// call, and it arms an allocation failure that fires at the lifecycle step of
// a non-accepted graph's rebuild — after that graph's surfaces and textures
// have already been rebuilt. The refusal therefore lands mid-rebuild with the
// candidate's allocation in place, which is exactly the state the engine's
// rollback must undo.
const ROLLBACK_PROBE = `
;window.__rollbackProbe = { events: [], armed: false, acceptedGraph: null }
;const __polyRecreateTextures = Pipeline.prototype.recreateTextures
;Pipeline.prototype.recreateTextures = function (...args) {
  const accepted = this.graph === window.__rollbackProbe.acceptedGraph
  window.__rollbackProbe.events.push(accepted ? 'restore-accepted' : 'allocate-candidate')
  return __polyRecreateTextures.apply(this, args)
}
;const __polyInitLifecycle = Pipeline.prototype.initLifecycleEffects
;Pipeline.prototype.initLifecycleEffects = function (...args) {
  const accepted = this.graph === window.__rollbackProbe.acceptedGraph
  if (window.__rollbackProbe.armed && !accepted) {
    window.__rollbackProbe.events.push('refuse')
    throw new Error('injected lifecycle failure')
  }
  return __polyInitLifecycle.apply(this, args)
}`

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

function program(effect) {
  if (effect === 'solid') return 'search synth\nsolid(color: [1, 0, 0]).write(o0)\nrender(o0)'
  return `search synth\n${effect}().write(o0)\nrender(o0)`
}

async function boot(page, backend) {
  const params = new URLSearchParams({ dsl: program('solid') })
  if (backend === 'webgpu') params.set('backend', 'webgpu')
  await page.goto(`/?${params}`)
  await page.waitForFunction(
    () =>
      document.getElementById('canvas')?.classList.contains('visible') &&
      window.__poly?.renderer?.isRunning === true,
    null,
    { timeout: 45000 }
  )
  // A WebGPU boot that silently fell back to WebGL2 would prove nothing, so
  // every leg asserts the renderer actually took the requested backend.
  const actual = await page.evaluate(() => window.__poly.renderer.backend)
  expect(actual, `the renderer must run the ${backend} backend, got ${actual}`).toBe(backend)
}

/** Texture and program totals the current pipeline's backend holds. */
async function counts(page) {
  return page.evaluate(() => {
    const pipeline = window.__poly.renderer.canvasRenderer._pipeline
    return { textures: pipeline.backend.textures.size, programs: pipeline.backend.programs.size }
  })
}

/**
 * Register the three resource-reclaim cases for one backend. Call at file
 * scope (WebGL2) or inside a describe that has pinned the WebGPU launch
 * arguments (WebGPU).
 * @param {'webgl2'|'webgpu'} backend
 */
export const register = (backend) => {
  test('distinct recompiles keep the GPU footprint flat', async ({ page }) => {
    await servedEngine(page)
    await boot(page, backend)

    // The recompiles must run on the one accepted pipeline. A compile that
    // forced a replacement pipeline would dispose and rebuild everything, and
    // hide a reclamation gap behind a fresh allocation.
    await page.evaluate(() => {
      window.__swapProbe = { pipeline: window.__poly.renderer.canvasRenderer._pipeline }
    })

    const seen = []
    for (const effect of EFFECTS.slice(1)) {
      const result = await page.evaluate(source => window.__poly.renderer.compile(source), program(effect))
      expect(result.success, `the ${effect} program must compile: ${result.error ?? ''}`).toBe(true)
      seen.push(await counts(page))
    }

    expect(await page.evaluate(() =>
      window.__swapProbe.pipeline === window.__poly.renderer.canvasRenderer._pipeline)).toBe(true)

    // Reclamation keeps every recompile's footprint bounded: the counts after
    // the last program must match the counts after the first, within the slack
    // a retained pool may hold. A stranded-resource leak adds a program per
    // distinct recompile, so any linear growth fails here.
    const afterFirst = seen[0]
    const afterLast = seen[seen.length - 1]
    expect(afterLast.textures).toBeLessThanOrEqual(afterFirst.textures + 2)
    expect(afterLast.programs).toBeLessThanOrEqual(afterFirst.programs + 1)
  })

  test('a refused compile keeps the accepted program running', async ({ page }) => {
    await servedEngine(page)
    await boot(page, backend)

    await page.evaluate(() => {
      window.__refusalProbe = { pipeline: window.__poly.renderer.canvasRenderer._pipeline }
    })
    const before = await counts(page)

    const result = await page.evaluate(source => window.__poly.renderer.compile(source), BROKEN)
    expect(result.success).toBe(false)

    // The accepted graph stays installed and keeps rendering on the pipeline
    // the refused candidate never displaced, and the candidate strands nothing.
    expect(await page.evaluate(() => window.__poly.renderer.isRunning)).toBe(true)
    expect(await page.evaluate(() =>
      window.__refusalProbe.pipeline === window.__poly.renderer.canvasRenderer._pipeline)).toBe(true)
    const after = await counts(page)
    expect(after.textures).toBeLessThanOrEqual(before.textures + 2)
    expect(after.programs).toBeLessThanOrEqual(before.programs + 1)
  })

  test('a refusal during resource rebuilding keeps the accepted graph intact', async ({ page }) => {
    await servedEngine(page, ROLLBACK_PROBE)
    await boot(page, backend)

    // The candidate declares its own particle textures, so its rebuild
    // allocates texture ids the accepted graph never owns.
    const candidate = 'search points, synth, render\n\nperlin()\n  .pointsEmit()\n  .life()\n  .pointsRender()\n  .write(o0)\n\nrender(o0)'

    await page.evaluate(() => {
      const pipeline = window.__poly.renderer.canvasRenderer._pipeline
      window.__rollbackProbe.acceptedGraph = pipeline.graph
      window.__rollbackSnapshot = {
        pipeline,
        textures: pipeline.backend.textures.size,
        programs: pipeline.backend.programs.size,
        ids: [...pipeline.backend.textures.keys()],
      }
      window.__rollbackProbe.armed = true
    })

    const result = await page.evaluate(source => window.__poly.renderer.compile(source), candidate)
    expect(result.success).toBe(false)
    await page.evaluate(() => { window.__rollbackProbe.armed = false })

    // The accepted pipeline stays installed and keeps rendering: the refused
    // candidate never displaced it.
    expect(await page.evaluate(() => window.__poly.renderer.isRunning)).toBe(true)
    expect(await page.evaluate(() =>
      window.__rollbackSnapshot.pipeline === window.__poly.renderer.canvasRenderer._pipeline)).toBe(true)

    // The refusal hit the candidate's rebuild after its allocation ran, and the
    // engine rebuilt the accepted graph's resources afterwards — the rollback
    // the swap refusal must run before the accepted pipeline keeps rendering.
    const events = await page.evaluate(() => window.__rollbackProbe.events)
    const firstRefuse = events.indexOf('refuse')
    expect(firstRefuse).toBeGreaterThanOrEqual(0)
    expect(events.slice(0, firstRefuse)).toContain('allocate-candidate')
    expect(events.indexOf('restore-accepted')).toBeGreaterThan(firstRefuse)

    // The accepted graph's own texture set is intact, and every texture the
    // refused candidate allocated is gone: the rollback reclaimed it.
    const ids = await page.evaluate(() => [...window.__poly.renderer.canvasRenderer._pipeline.backend.textures.keys()])
    const snapshot = await page.evaluate(() => window.__rollbackSnapshot)
    expect(ids.filter(id => !snapshot.ids.includes(id))).toEqual([])
    expect(snapshot.ids.filter(id => !ids.includes(id))).toEqual([])

    // The compiled program count matches the accepted graph's own too.
    const { programs } = await counts(page)
    expect(programs).toBeLessThanOrEqual(snapshot.programs + 1)
  })
}
