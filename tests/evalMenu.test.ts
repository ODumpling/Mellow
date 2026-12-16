import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import { perform, record, type Recorder } from '../server/engine.ts'
import type { Step } from '../src/definition.ts'

async function serve(t: { after(fn: () => unknown): void }, pages: Record<string, string>) {
  const server = createServer((req, res) => {
    const body = pages[new URL(req.url ?? '/', 'http://x').pathname]
    if (body === undefined) return void res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><meta charset="utf-8">' + body)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
}

test('recorder right-click context menu adds element and page evaluations', async (t) => {
  const base = await serve(t, {
    '/shop/cart': `
      <h1 data-testid="heading">Your Basket</h1>
      <p id="total">Total £12.00</p>
      <label>Email <input id="email" value="ada@example.com"></label>
      <label>Password <input id="pw" type="password" value="super-secret"></label>
      <label for="plan">Plan</label><select id="plan"><option>Solo</option><option selected>Team</option></select>
      <button id="danger" onclick="window.__clicked = true">Do not click</button>
      <iframe name="summary" src="/frame"></iframe>
    `,
    '/frame': `<p id="note">Free delivery</p>`,
  })

  const steps: Step[] = []
  const ctrl: Recorder = { base }
  const browser = await record(base + 'shop/cart', steps, () => {}, true, ctrl)
  t.after(() => browser.close())
  const page = browser.contexts()[0].pages()[0]
  page.setDefaultTimeout(5000)

  const menu = page.locator('mellow-eval-menu').getByRole('menu', { name: 'Add evaluation' })
  const item = (name: RegExp) => menu.getByRole('menuitem', { name })

  // 1. Right-click a text element: offers Check visible, Check text, Check count, Check URL.
  await page.locator('#total').click({ button: 'right' })
  await menu.waitFor()
  assert.equal(await item(/^Check visible/).count(), 1)
  assert.equal(await item(/^Check text/).count(), 1)
  assert.equal(await item(/^Check count/).count(), 1)
  assert.equal(await item(/^Check URL/).count(), 1)
  assert.equal(await item(/^Check value/).count(), 0)
  await item(/^Check text/).click()
  await menu.waitFor({ state: 'hidden' })

  // Wait for the binding to settle.
  await page.waitForTimeout(50)
  assert.equal(steps.length, 1)
  assert.equal(steps[0].action, 'Check text')
  assert.equal(steps[0].value, 'Total £12.00')
  assert.notEqual(steps[0].target.by, 'text')

  // 2. Check visible on a heading with data-testid.
  await page.getByTestId('heading').click({ button: 'right' })
  await menu.waitFor()
  await item(/^Check visible/).click()
  await menu.waitFor({ state: 'hidden' })

  // 3. Check value on a text input and a select.
  await page.getByLabel('Email').click({ button: 'right' })
  await menu.waitFor()
  assert.equal(await item(/^Check value/).count(), 1)
  assert.equal(await item(/^Check text/).count(), 0)
  await item(/^Check value/).click()
  await menu.waitFor({ state: 'hidden' })

  await page.getByLabel('Plan').click({ button: 'right' })
  await menu.waitFor()
  await item(/^Check value/).click()
  await menu.waitFor({ state: 'hidden' })

  // 4. Sensitive password field never offers Check value or Check text.
  await page.getByLabel('Password').click({ button: 'right' })
  await menu.waitFor()
  assert.equal(await item(/^Check value/).count(), 0)
  assert.equal(await item(/^Check text/).count(), 0)
  assert.equal(await item(/^Check visible/).count(), 1)
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })

  // 5. Check count and Check URL.
  await page.locator('#total').click({ button: 'right' })
  await menu.waitFor()
  await item(/^Check count/).click()
  await menu.waitFor({ state: 'hidden' })

  await page.locator('#total').click({ button: 'right' })
  await menu.waitFor()
  await item(/^Check URL/).click()
  await menu.waitFor({ state: 'hidden' })

  // 6. Clicking outside dismisses the menu without clicking the underlying button or recording a Click.
  await page.locator('#total').click({ button: 'right' })
  await menu.waitFor()
  await page.locator('#danger').click()
  await menu.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => (window as unknown as { __clicked?: boolean }).__clicked), undefined)

  // 7. Right-clicking inside an iframe records the frame path and Check URL uses the top page URL.
  const frame = page.frameLocator('iframe[name="summary"]')
  const frameMenu = frame.locator('mellow-eval-menu').getByRole('menu', { name: 'Add evaluation' })
  await frame.locator('#note').click({ button: 'right' })
  await frameMenu.waitFor()
  await frameMenu.getByRole('menuitem', { name: /^Check text/ }).click()
  await frameMenu.waitFor({ state: 'hidden' })

  await frame.locator('#note').click({ button: 'right' })
  await frameMenu.waitFor()
  await frameMenu.getByRole('menuitem', { name: /^Check URL/ }).click()
  await frameMenu.waitFor({ state: 'hidden' })

  // 8. Shift + right-click and paused recording do not open the custom menu.
  await page.locator('#total').click({ button: 'right', modifiers: ['Shift'] })
  await page.waitForTimeout(50)
  assert.equal(await menu.isVisible(), false)

  ctrl.paused = true
  await page.waitForTimeout(50)
  await page.locator('#total').click({ button: 'right' })
  await page.waitForTimeout(50)
  assert.equal(await menu.isVisible(), false)

  await page.waitForTimeout(100)
  assert.deepEqual(
    steps.map((s) => [s.action, s.value]),
    [
      ['Check text', 'Total £12.00'],
      ['Check visible', ''],
      ['Check value', 'ada@example.com'],
      ['Check value', 'Team'],
      ['Check count', '1'],
      ['Check URL', ''],
      ['Check text', 'Free delivery'],
      ['Check URL', ''],
    ],
  )
  assert.equal(steps[5].target, 'shop/cart')
  assert.equal(steps[7].target, 'shop/cart')
  assert.deepEqual((steps[6].target as { frame?: unknown }).frame, [{ by: 'name', value: 'summary' }])

  // 9. Every recorded evaluation step actually passes when replayed by the runner.
  const runner = await chromium.launch()
  t.after(() => runner.close())
  const runPage = await runner.newPage()
  await runPage.goto(base + 'shop/cart')
  for (const s of steps) {
    await perform(runPage, s, base)
  }
})
