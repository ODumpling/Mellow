import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { locate, perform, record, timeouts } from '../server/engine.ts'
import { createStep, type Step, type Target } from '../src/definition.ts'
import type { Frame } from '../src/model.ts'

// Each element is tagged with data-k for lookup in the test only (not a test ID).
const fixture = `<!doctype html><meta charset="utf-8"><title>Fixture</title>
<main>
  <button data-k="save">Save draft</button>
  <button data-k="icon" data-testid="close-dialog"><svg aria-hidden="true" width="9" height="9"></svg></button>
  <label for="when">Delivery date</label><input id="when" data-k="date" type="date">
  <span data-k="pill">Express</span>
  <input data-k="coupon" placeholder="Coupon code">
  <a href="#help" data-k="help"><span data-k="help-inner">Help</span></a>
  <span id="total" data-k="total">£12.00</span>
  <section><button data-k="delete-1">Delete</button></section>
  <section><button data-k="delete-2">Delete</button></section>
  <div><div data-k="tile"></div><div></div></div>
  <button data-k="more" onclick="setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<button data-k=loaded>Loaded item</button>'), 600)">Load more</button>
</main>`

async function serve() {
  const server = createServer((_, res) => res.setHeader('content-type', 'text/html').end(fixture))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { url: 'http://127.0.0.1:' + port + '/', close: () => server.close() }
}
const generate = (p: Page, key: string): Promise<Target> =>
  p.evaluate((k) => {
    const w = window as unknown as {
      mellowLocator: { target(e: Element): unknown; resolve(e: Element): Element }
    }
    return w.mellowLocator.target(
      w.mellowLocator.resolve(document.querySelector(`[data-k="${k}"]`)!),
    )
  }, key) as Promise<Target>
/** The target resolves with Playwright to exactly the element it was generated for. */
async function resolvesTo(p: Page, t: Target, key: string) {
  const el = locate(p, t)
  assert.equal(await el.count(), 1, JSON.stringify(t))
  assert.equal(await el.getAttribute('data-k'), key, JSON.stringify(t))
}

test('locators', async (t) => {
  const site = await serve()
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    site.close()
  })
  const p = await browser.newPage()
  await p.addInitScript({ path: join(process.cwd(), 'server', 'locator.js') })
  await p.goto(site.url)

  await t.test(
    'generator prefers role and name, then test ID, then label or text, then CSS',
    async () => {
      const expected: [string, Target, string?][] = [
        ['save', { by: 'role', role: 'button', value: 'Save draft' }],
        ['coupon', { by: 'role', role: 'textbox', value: 'Coupon code' }],
        ['help-inner', { by: 'role', role: 'link', value: 'Help' }, 'help'],
        // No accessible name: the test ID wins over CSS.
        ['icon', { by: 'testid', value: 'close-dialog' }],
        // Date inputs have no role here, so the field label is next.
        ['date', { by: 'label', value: 'Delivery date' }],
        ['pill', { by: 'text', value: 'Express' }],
        // Text without letters changes between runs: a stable ID is used instead.
        ['total', { by: 'css', value: '#total' }],
        // Two buttons share a role, name and text: only a CSS path is unique.
        ['delete-2', { by: 'css', value: 'section:nth-child(10) > button:nth-child(1)' }],
        ['tile', { by: 'css', value: 'div:nth-child(11) > div:nth-child(1)' }],
      ]
      for (const [key, target, resolved] of expected) {
        const generated = await generate(p, key)
        assert.deepEqual(generated, target, key)
        await resolvesTo(p, generated, resolved ?? key)
      }
    },
  )

  await t.test('ambiguous and missing targets fail within a bounded time', async () => {
    const run = async (s: Step) => {
      const frame: Frame = { start: 0, end: 0 }
      const started = Date.now()
      const error = await perform(p, s, site.url, frame).then(
        () => undefined,
        (e: Error) => e.message,
      )
      return { error, frame, took: Date.now() - started }
    }
    const ambiguous = await run(
      createStep({
        action: 'Click',
        target: { by: 'role', role: 'button', value: 'Delete' },
        value: '',
      }),
    )
    assert.match(ambiguous.error!, /button “Delete” matches 2 elements/)
    assert.equal(ambiguous.frame.matches, 2)
    const missing = await run(
      createStep({ action: 'Click', target: { by: 'text', value: 'Nowhere' }, value: '' }),
    )
    assert.match(missing.error!, /No element matches text “Nowhere”/)
    assert.equal(missing.frame.matches, 0)
    assert.ok(missing.took < timeouts.step + 1000, 'took ' + missing.took)
    const text = await run(
      createStep({ action: 'Check text', target: { by: 'css', value: '#total' }, value: '£99' }),
    )
    assert.match(text.error!, /Expected “£99” · Saw “£12.00”/)
    assert.equal(text.frame.matches, 1)
    assert.ok(text.took < timeouts.step + 1000, 'took ' + text.took)
  })

  await t.test(
    'recorded steps replay by waiting for conditions, without fixed sleeps',
    async () => {
      const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
      const recorder = await record(site.url, steps, () => {}, true)
      try {
        const page = recorder.contexts()[0].pages()[0]
        await page.getByText('Save draft').click()
        await page.getByPlaceholder('Coupon code').fill('SPRING')
        await page.locator('[data-k=delete-2]').click()
        await page.getByText('Load more').click()
        await page.getByText('Loaded item').click()
        await page.waitForFunction(() => document.activeElement?.textContent === 'Loaded item')
      } finally {
        await recorder.close()
      }
      assert.deepEqual(
        steps.slice(1).map((s) => [s.action, s.target]),
        [
          ['Click', { by: 'role', role: 'button', value: 'Save draft' }],
          ['Fill', { by: 'role', role: 'textbox', value: 'Coupon code' }],
          ['Click', { by: 'css', value: 'section:nth-child(10) > button:nth-child(1)' }],
          ['Click', { by: 'role', role: 'button', value: 'Load more' }],
          // Appears 600 ms after the previous click. Replay waits for it instead of sleeping.
          ['Click', { by: 'role', role: 'button', value: 'Loaded item' }],
        ],
      )
      const fresh = await browser.newPage()
      for (const s of steps) await perform(fresh, s, site.url)
      await fresh.close()
      // The runner's step code has no fixed delays.
      for (const fn of [perform, locate])
        assert.doesNotMatch(fn.toString(), /waitForTimeout|setTimeout/)
    },
  )
})
