import { chromium, type Browser, type Page, type Request } from 'playwright'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { address, type Run, type RequestInfo } from '../src/model.ts'
import { createStep, parseDefinition, resolve, stepDraft, type Step } from '../src/definition.ts'
export function locate(p: Page, t: string) {
  if (/^(css=|#|\.|\[|\/\/)/.test(t)) return p.locator(t)
  return p
    .getByLabel(t, { exact: true })
    .or(p.getByText(t, { exact: true }))
    .or(p.getByRole('button', { name: t, exact: true }))
}
async function perform(p: Page, s: Step, base: string, vars?: Record<string, string>) {
  const el = locate(p, s.target)
  const value = () => resolve(s.value, vars)
  switch (s.action) {
    case 'Open':
      await p.goto(address(base, s.target), { waitUntil: 'domcontentloaded', timeout: 15000 })
      break
    case 'Click':
      await el.click()
      break
    case 'Fill':
      await el.fill(value())
      break
    case 'Select':
      await el.selectOption(value().split('\n'))
      break
    case 'Press':
      await el.press(value())
      break
    case 'Check visible':
      await el.waitFor({ state: 'visible' })
      break
    case 'Check URL':
      await p.waitForURL(address(base, s.target))
      break
    case 'Check text': {
      const expected = value(),
        deadline = Date.now() + 3000
      let actual = ''
      do {
        actual = await el.innerText()
        if (actual.includes(expected)) return
        await p.waitForTimeout(100)
      } while (Date.now() < deadline)
      // The unresolved value keeps variable contents out of the report.
      throw Error('Expected “' + s.value + '” · Saw “' + actual.slice(0, 160) + '”')
    }
  }
}
// capture: false skips screenshots and request recording (capture-cost benchmark baseline).
export type Control = {
  browser?: Browser
  paused?: boolean
  cancel?: boolean
  once?: boolean
  capture?: boolean
  /** Environment variables for `{{name}}` references, read when the run starts. Never saved. */
  variables?: Record<string, string>
  /** Local debugger: step IDs to pause before. */
  breakpoints?: Set<string>
  /** Local debugger, Run to here: pause after this step. */
  through?: string
}
export async function execute(r: Run, ctrl: Control, dir: string, save: () => void) {
  // Step active for new requests: -1 is setup, frames.length after the loop is teardown.
  let i = -1,
    bytes = 0,
    closing = false
  const pending = new Map<Request, RequestInfo>()
  const seen = new Set<string>()
  const start = performance.now(),
    now = () => Math.round(performance.now() - start)
  try {
    r.status = 'Running'
    save()
    // The runner consumes the same validated definition the editor saves.
    const { steps } = (r.test = { ...r.test, ...parseDefinition(r.test) })
    const browser = (ctrl.browser = await chromium.launch())
    if (ctrl.cancel) return
    const p = await browser.newPage({ viewport: { width: 1100, height: 680 } })
    p.setDefaultTimeout(3500)
    p.on('request', (req) => {
      if (r.requests.length >= 2000) {
        r.truncated = true
        return
      }
      const u = new URL(req.url())
      const row: RequestInfo = {
        id: r.requests.length,
        url: (u.origin + u.pathname).slice(0, 500),
        start: now(),
        method: req.method(),
        origin: i,
        type: req.resourceType(),
      }
      pending.set(req, row)
      r.requests.push(row)
    })
    p.on('response', (res) => {
      const item = pending.get(res.request())
      if (!item) return
      // Headers received. Chromium may never report the body finished if the page leaves it unread.
      item.end = now()
      item.status = res.status()
      const len = Number(res.headers()['content-length'])
      if (len >= 0) item.bytes = len
    })
    function finish(req: Request, failure?: string) {
      const item = pending.get(req)
      if (!item) return
      pending.delete(req)
      // Aborts caused by closing the browser are capture ending, not application failures.
      if (failure && (closing || ctrl.cancel)) {
        if (item.end === undefined) item.interrupted = true
      } else {
        item.end = now()
        item.status ??= 0
        if (failure) item.failure = failure.slice(0, 200)
      }
    }
    p.on('requestfinished', (req) => finish(req))
    p.on('requestfailed', (req) => finish(req, req.failure()?.errorText || 'Failed'))
    if (ctrl.capture === false)
      for (const e of ['request', 'response', 'requestfinished', 'requestfailed'] as const)
        p.removeAllListeners(e)
    for (const s of steps) {
      // Breakpoint: pause before this step. Step or resume then executes it.
      if (ctrl.breakpoints?.has(s.id)) ctrl.paused = true
      if (ctrl.paused) {
        r.status = 'Paused'
        save()
        while (ctrl.paused && !ctrl.cancel) await new Promise((resolve) => setTimeout(resolve, 80))
        r.status = 'Running'
      }
      if (ctrl.cancel) break
      i = r.frames.length
      const frame: Run['frames'][number] = { step: s.id, start: now(), end: 0 }
      r.frames.push(frame)
      save()
      try {
        await perform(p, s, r.env.url, ctrl.variables)
      } catch (e) {
        if (!ctrl.cancel) frame.error = (e as Error).message.split('\n')[0].slice(0, 300)
      }
      frame.end = now()
      if (ctrl.cancel) {
        frame.interrupted = true
        break
      }
      if (ctrl.capture !== false)
        try {
          const img = await p.screenshot({
            type: 'jpeg',
            quality: 62,
            timeout: 2000,
            mask: [p.locator('input, textarea, [contenteditable=true]')],
            maskColor: '#c9cdd9',
          })
          const hash = createHash('sha256').update(img).digest('hex') + '.jpg'
          if (seen.has(hash)) frame.image = hash
          else if (bytes + img.length < (frame.error ? 10 : 9) * 1024 * 1024) {
            writeFileSync(join(dir, hash), img)
            seen.add(hash)
            bytes += img.length
            frame.image = hash
          } else r.truncated = true
        } catch {
          r.truncated = true
        }
      if (frame.error) {
        r.status = 'Failed'
        return
      }
      // Step once, or Run to here reached its step: pause before the next step.
      if (ctrl.once || s.id === ctrl.through) {
        ctrl.once = false
        ctrl.paused = true
      }
    }
    r.status = 'Passed'
  } catch (e) {
    r.error = (e as Error).message.split('\n')[0]
    r.status = 'Failed'
  } finally {
    i = r.frames.length
    closing = true
    await ctrl.browser?.close().catch(() => {})
    for (const item of pending.values()) if (item.end === undefined) item.interrupted = true
    if (ctrl.cancel) {
      r.status = 'Cancelled'
      delete r.error
    }
    r.duration = now()
    save()
  }
}
/** Live recorder state. While `paused`, nothing is captured. `base` is the environment URL. */
export type Recorder = { paused?: boolean; base?: string }
/** Open target for `url`: relative to the environment when inside it, absolute otherwise. */
export function relative(url: string, base?: string) {
  const root = base && (base.endsWith('/') ? base : base + '/')
  if (!root || !url.startsWith(root)) return url
  const rest = url.slice(root.length)
  return !rest ? '.' : /^[^/?#]*:/.test(rest) ? './' + rest : rest
}
export async function record(
  url: string,
  steps: Step[],
  done: () => void,
  headless = false,
  ctrl: Recorder = {},
) {
  const browser = await chromium.launch({ headless })
  try {
    const p = await browser.newPage()
    // Navigating while paused leaves the page somewhere the recorded steps never went:
    // the first step after resuming opens that page so the test replays from there.
    let moved = false
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame() && ctrl.paused) moved = true
    })
    await p.exposeBinding('mellowStep', ({ frame }, data: unknown) => {
      if (frame !== p.mainFrame() || ctrl.paused || steps.length + +moved >= 200) return
      const parsed = stepDraft.safeParse(data)
      if (!parsed.success) return
      if (moved)
        steps.push(
          createStep({ action: 'Open', target: relative(frame.url(), ctrl.base), value: '' }),
        )
      moved = false
      steps.push(createStep(parsed.data))
    })
    await p.addInitScript({ path: join(process.cwd(), 'server', 'capture.js') })
    p.on('close', () => void browser.close())
    browser.on('disconnected', done)
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
    return browser
  } catch (e) {
    await browser.close()
    throw e
  }
}
