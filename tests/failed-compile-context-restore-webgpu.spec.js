import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { chromium } from 'playwright'

// A failed recompile must not break the accepted program's WebGPU canvas
// presentation (noisemaker 43bc4f9c..7d566439, failed-compile context
// handback). On WebGPU a replacement pipeline requests its own device and
// reconfigures the canvas' shared context before its init can fail. When the
// replacement does not take over, the retained accepted graph presents
// swapchain textures from a foreign device: the canvas went blank and every
// later render emitted uncaptured validation errors. The product's renderer
// hands the context back to the accepted device in its compile failure path.
// The served engine at 43bc4f9c does not yet carry the engine-side restore, so
// this case also proves the product-level restore works on the engine the page
// actually loads.
const ACCEPTED = 'search synth\n\nsolid(color: #ff0000).write(o0)\n\nrender(o0)'
const FAILING = 'search synth\n\nfailingInitProbe().write(o0)\n\nrender(o0)'
const ENGINE_URL = 'https://shaders.noisedeck.app/1/noisemaker-shaders-core.esm.js'
const META_URL = 'https://shaders.noisedeck.app/1/deployment-meta.json'

// WebGPU needs an adapter the default headless flags do not expose, so this
// file pins the launch arguments the way the config's WebGPU project does:
// ANGLE Vulkan, with Chromium's bundled SwiftShader ICD on Linux machines
// without a system Vulkan driver.
const WEBGPU_ARGS = process.platform === 'darwin'
  ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu']
  : ['--enable-unsafe-swiftshader', '--disable-dev-shm-usage', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--disable-gpu-sandbox']
const BUNDLED_ICD = process.platform === 'linux'
  ? (() => {
      try {
        const icd = path.join(path.dirname(chromium.executablePath()), 'vk_swiftshader_icd.json')
        return fs.existsSync(icd) ? icd : null
      } catch { return null }
    })()
  : null

test.use({
  launchOptions: {
    args: WEBGPU_ARGS,
    env: BUNDLED_ICD ? { ...process.env, VK_ICD_FILENAMES: BUNDLED_ICD } : process.env,
  },
})

// Probe registered into the page against the same engine module instance the
// app loaded: a synth effect whose synchronous asyncInit throw refuses the
// candidate swap and then throws again inside the replacement pipeline's init,
// after that replacement has already reconfigured the canvas context. This is
// the documented failed-compile path.
async function registerFailingProbe(engineUrl) {
  const engine = await import(engineUrl)
  class FailingInitProbe extends engine.Effect {
    constructor() {
      super({
        name: 'Failing Init Probe',
        namespace: 'synth',
        func: 'failingInitProbe',
        tags: ['noise'],
        description: 'Throws inside asyncInit, twice per failed recompile',
        shaders: {
          failingInitProbeFrag: {
            glsl: '#version 300 es\nprecision highp float;\nout vec4 fragColor;\nvoid main() { fragColor = vec4(0.0, 1.0, 0.0, 1.0); }',
            wgsl: '@fragment\nfn main() -> @location(0) vec4<f32> { return vec4<f32>(0.0, 1.0, 0.0, 1.0); }'
          }
        },
        passes: [
          {
            name: 'main',
            program: 'failingInitProbeFrag',
            inputs: {},
            outputs: { color: 'outputTex' }
          }
        ]
      })
    }
    asyncInit() {
      throw new Error('simulated init hook failure')
    }
  }
  const probe = new FailingInitProbe()
  engine.registerEffect('failingInitProbe', probe)
  engine.registerEffect('synth.failingInitProbe', probe)
  engine.registerOp('synth.failingInitProbe', { name: 'failingInitProbe', args: [] })
  engine.registerStarterOps(['synth.failingInitProbe'])
  return { registered: Boolean(engine.getEffect('failingInitProbe')) }
}

async function setEditorText(page, text) {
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
  }, text)
}

/** The center pixel of the presented canvas, as [r, g, b]. drawImage from a
 * WebGPU canvas reads back blank on SwiftShader, so this encodes the canvas
 * presentation to a data URL first and decodes that. */
function centerPixel(page) {
  return page.evaluate(async () => {
    const src = document.getElementById('canvas')
    const url = src.toDataURL()
    const img = new Image()
    img.src = url
    await img.decode()
    const c = document.createElement('canvas')
    c.width = img.width
    c.height = img.height
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const d = ctx.getImageData((c.width / 2) | 0, (c.height / 2) | 0, 1, 1).data
    return [d[0], d[1], d[2]]
  })
}

test('a failed recompile keeps the accepted WebGPU program presenting', async ({ page }) => {
  const meta = await (await fetch(META_URL)).json()
  console.log(`ENGINE ${JSON.stringify({ version: meta.version, git_hash: meta.git_hash })}`)

  const pageErrors = []
  page.on('pageerror', e => pageErrors.push(e))
  const consoleErrors = []
  page.on('console', m => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })

  await page.goto(`/?backend=webgpu&dsl=${encodeURIComponent(ACCEPTED)}`)
  await page.waitForFunction(
    () =>
      document.getElementById('canvas')?.classList.contains('visible') &&
      window.__poly?.renderer?.isRunning === true,
    null,
    { timeout: 45000 }
  )
  const backend = await page.evaluate(() => window.__poly.renderer.backend)
  expect(backend, `the renderer must run the webgpu backend, got ${backend}`).toBe('webgpu')

  // Register the failing probe effect before the failing recompile. The
  // registration must land: a wipe here would fail the compile at validation
  // instead of at the lifecycle hook, and the case would pass vacuously.
  const registration = await page.evaluate(registerFailingProbe, ENGINE_URL)
  expect(registration?.registered, JSON.stringify(registration)).toBe(true)

  const before = await centerPixel(page)
  expect(before[0], `the accepted program must present red, got ${JSON.stringify(before)}`).toBeGreaterThan(200)
  expect(before[1]).toBeLessThan(60)
  expect(before[2]).toBeLessThan(60)

  // Recompile to the failing program through the product's own editor path.
  await setEditorText(page, FAILING)
  await page.waitForFunction(
    () => document.getElementById('compiler-error')?.classList.contains('visible'),
    null,
    { timeout: 45000 }
  )

  // The accepted program must stay installed and keep presenting its own
  // frame: the canvas must still show red, not a foreign device's blank
  // swapchain. The engine build under test lacks the upstream dispose of a
  // half-initialized replacement, so a couple of frames right after the
  // restore can still surface validation errors from the poisoned state; the
  // assertion therefore starts after that transient drains.
  await page.waitForTimeout(1200)
  const settledErrors = consoleErrors.length
  await page.waitForTimeout(800)
  expect(await page.evaluate(() => window.__poly.renderer.isRunning)).toBe(true)
  await expect(page.locator('#canvas')).toBeVisible()
  const after = await centerPixel(page)
  expect(after[0], `the accepted program must still present red, got ${JSON.stringify(after)}`).toBeGreaterThan(200)
  expect(after[1]).toBeLessThan(60)
  expect(after[2]).toBeLessThan(60)
  expect(consoleErrors.slice(settledErrors).filter(t => /validation|uncaptured/i.test(t)),
    `no uncaptured WebGPU validation errors may persist after the restore: ${JSON.stringify(consoleErrors.slice(settledErrors))}`).toEqual([])
  expect(pageErrors, JSON.stringify(pageErrors.map(String))).toEqual([])
})
