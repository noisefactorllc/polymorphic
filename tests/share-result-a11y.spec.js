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

async function openShareResult(page) {
    await page.route('https://sharing.noisedeck.app/api/images', route =>
        route.fulfill({
            status: 201,
            json: { id: 'f'.repeat(64), url: 'unused', mimeType: 'image/jpeg', width: 1, height: 1 },
        })
    )
    await page.route('https://sharing.noisedeck.app/api/embed/shorten', route =>
        route.fulfill({
            status: 200,
            json: { code: 'a11y01', shortUrl: 'https://sharing.noisedeck.app/s/a11y01' },
        })
    )
    await page.goto(`/?dsl=${encodeURIComponent(BOOT_DSL)}`)
    await page.waitForFunction(() => Boolean(window.PolymorphicAgent))
    await page.evaluate(() => window.PolymorphicAgent.ready)

    await page.evaluate(() => document.getElementById('shareProgram').click())
    await page.click('#share-submit-btn')
    await expect(page.locator('#share-result')).toBeVisible()
}

test('the share result copy control announces its tooltip text', async ({ page }) => {
    await openShareResult(page)

    const copyBtn = page.locator('#share-copy-btn')
    await expect(copyBtn).toBeVisible()
    await expect(copyBtn).toHaveAttribute('data-title', 'Copy URL')
    expect(await copyBtn.getAttribute('title')).toBeNull()

    const cdp = await page.context().newCDPSession(page)
    const node = await axNode(cdp, 'document.getElementById("share-copy-btn")')
    expect(node.role?.value).toBe('button')
    expect(node.name?.value).toBe('Copy URL')

    await expect(page.locator('#share-result').getByRole('button', {
        name: 'Copy URL',
        exact: true,
    })).toHaveCount(1)
})

test('the share result url field announces a name', async ({ page }) => {
    await openShareResult(page)

    const urlField = page.locator('#share-url')
    await expect(urlField).toBeVisible()
    await expect(urlField).toHaveValue('https://sharing.noisedeck.app/s/a11y01')

    const cdp = await page.context().newCDPSession(page)
    const node = await axNode(cdp, 'document.getElementById("share-url")')
    expect(node.role?.value).toBe('textbox')
    expect(node.name?.value?.trim()).toBeTruthy()
})
