// Shared fixtures for the documented WebGPU failed-compile path: a synth
// effect whose synchronous asyncInit throw refuses the candidate swap and
// then throws again inside the replacement pipeline's init, after that
// replacement has already reconfigured the canvas context.
export const ACCEPTED = 'search synth\n\nsolid(color: #ff0000).write(o0)\n\nrender(o0)'
export const FAILING = 'search synth\n\nfailingInitProbe().write(o0)\n\nrender(o0)'
export const ENGINE_URL = 'https://shaders.noisedeck.app/1/noisemaker-shaders-core.esm.js'
export const META_URL = 'https://shaders.noisedeck.app/1/deployment-meta.json'

export async function registerFailingProbe(engineUrl) {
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

export async function setEditorText(page, text) {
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
