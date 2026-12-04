import { test, expect } from '@playwright/test'

// The served engine must reclaim the GPU resources a program swap leaves
// behind (GAP-127). Recompiling a new program on the live renderer used to
// strand the swapped-out graph's programs in the backend, so a live-coding
// session's GPU footprint grew with every distinct program the editor
// compiled. This spec drives this product's own compile path through a
// sequence of distinct programs and holds the backend's program and texture
// counts flat.
const EFFECTS = ['solid', 'perlin', 'julia', 'gradient', 'shape', 'osc2d', 'cell', 'pattern']
// A malformed program: the parser refuses it, so the engine must keep the
// accepted program running instead of swapping to a broken candidate.
const BROKEN = 'search synth\nsolid(color: [1, 0, 0'

function program(effect) {
  if (effect === 'solid') return 'search synth\nsolid(color: [1, 0, 0]).write(o0)\nrender(o0)'
  return `search synth\n${effect}().write(o0)\nrender(o0)`
}

async function boot(page) {
  await page.goto(`/?dsl=${encodeURIComponent(program('solid'))}`)
  await page.waitForFunction(
    () =>
      document.getElementById('canvas')?.classList.contains('visible') &&
      window.__poly?.renderer?.isRunning === true,
    null,
    { timeout: 45000 }
  )
}

/** Texture and program totals the current pipeline's backend holds. */
async function counts(page) {
  return page.evaluate(() => {
    const pipeline = window.__poly.renderer.canvasRenderer._pipeline
    return { textures: pipeline.backend.textures.size, programs: pipeline.backend.programs.size }
  })
}

test('distinct recompiles keep the GPU footprint flat', async ({ page }) => {
  await boot(page)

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
  await boot(page)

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
