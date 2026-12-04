import fs from 'node:fs'
import path from 'node:path'
import { test } from '@playwright/test'
import { chromium } from 'playwright'
import { register } from './programSwapResourceReclaimCases.js'

// The resource-reclaim cases on this product's WebGPU backend (?backend=webgpu).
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

register('webgpu')
