// SPDX-License-Identifier: MIT
import { test, expect } from '@playwright/test'
import { installHandfishLocal } from './handfishLocal.js'

installHandfishLocal(test)

const BOOT_DSL = 'search synth\nsolid(color: #003366).write(o0)\nrender(o0)'

async function axNode(cdp, expression) {
    const { result } = await cdp.send('Runtime.evaluate', { expression })
    expect(result.objectId, `${expression} must resolve to an element`).toBeTruthy()
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { objectId: result.objectId })
    return nodes[0]
}

test('the sharing-url field announces its visible label', async ({ page }) => {
    await page.goto(`/?dsl=${encodeURIComponent(BOOT_DSL)}`)
    await page.waitForFunction(() => Boolean(window.PolymorphicAgent))
    await page.evaluate(() => window.PolymorphicAgent.ready)

    await page.evaluate(() => document.getElementById('importFromUrlMenuItem').click())
    const input = page.locator('.import-url-input')
    await expect(input).toBeVisible()

    const cdp = await page.context().newCDPSession(page)
    const node = await axNode(cdp, 'document.querySelector(".import-url-input")')
    expect(node.role?.value).toBe('textbox')
    expect(node.name?.value).toBe('sharing url or code')

    await expect(page.locator('.import-url-dialog').getByRole('textbox', {
        name: 'sharing url or code',
        exact: true,
    })).toHaveCount(1)

    const labelMeta = await input.evaluate(el => ({
        id: el.id,
        labels: [...(el.labels || [])].map(l => l.textContent?.trim()),
    }))
    expect(labelMeta.id).toBeTruthy()
    expect(labelMeta.labels).toEqual(['sharing url or code'])
})
