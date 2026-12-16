import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Frame as PageFrame,
  type FrameLocator,
  type Locator,
  type Page,
  type Request,
} from 'playwright'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeBrowser, openBrowser, runArgs } from './browser.ts'
import {
  address,
  type Candidate,
  type BodyExcerpts,
  type Dropped,
  type Frame,
  type PickerState,
  type Run,
  type RequestInfo,
} from '../src/model.ts'
import { outcome, quote, requestOutcome, short } from '../src/checks.ts'
import {
  createStep,
  describeFrame,
  describeTarget,
  frameRef,
  isPageStep,
  maxScreenshotBytes,
  parseDefinition,
  resolve,
  stepDraft,
  target,
  variablesIn,
  type FrameRef,
  type Step,
  type Target,
} from '../src/definition.ts'
import { compareScreenshots, pngDimensions } from './screenshot.ts'
import {
  redactCaseInfo,
  excerpt,
  excerptable,
  minSecretLength,
  redactText,
  redactUrl,
  snapshot,
} from './redact.ts'
import { evidenceCap, failureReserve } from '../src/evidence.ts'
import type { RecordPlace, ReplayFailure } from '../src/editor.ts'

/** Upper bounds for every wait. Steps never sleep for a fixed time. */
export const timeouts = { step: 3500, navigation: 15000 }

type AriaRole = Parameters<Page['getByRole']>[0]
type Root = Page | FrameLocator
// A CSS string: quotes and backslashes escaped, line breaks and other controls as hex escapes.
const cssString = (v: string) =>
  '"' +
  v
    .replace(/["\\]/g, '\\$&')
    .replace(/[\0-\x1f\x7f]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ') +
  '"'
const attribute = (name: string, op: string, v: string) =>
  ':is(iframe, frame)[' + name + op + cssString(v) + ']'
/** The frame elements in `root` that one frame path entry matches. */
function frameElements(root: Root, f: FrameRef): Locator {
  switch (f.by) {
    case 'name':
      return root.locator(attribute('name', '=', f.value))
    case 'title':
      return root.locator(attribute('title', '=', f.value))
    case 'src':
      return root.locator(attribute('src', '*=', f.value))
    case 'index':
      return root.locator('iframe, frame').nth(Number(f.value))
  }
}
/** The page, or the frame a target's frame path leads to. Lazy: nothing is resolved yet. */
const frameOf = (p: Page, t: Target): Root =>
  (t.frame ?? []).reduce<Root>((root, f) => frameElements(root, f).contentFrame(), p)

export function locate(p: Page, t: Target): Locator {
  const root = frameOf(p, t)
  switch (t.by) {
    case 'role':
      return root.getByRole(t.role as AriaRole, { name: t.value, exact: true })
    case 'testid':
      return root.getByTestId(t.value)
    case 'label':
      return root.getByLabel(t.value, { exact: true })
    case 'text':
      return root.getByText(t.value, { exact: true })
    case 'css':
      return root.locator(t.value)
    case 'any':
      return root
        .getByLabel(t.value, { exact: true })
        .or(root.getByText(t.value, { exact: true }))
        .or(root.getByRole('button', { name: t.value, exact: true }))
  }
}

/**
 * Waits until every frame on the target's frame path is attached, each matching exactly one frame
 * element. Throws a "frame not found" error naming the frame otherwise. Immediate with `wait: false`.
 */
async function reachFrame(p: Page, t: Target, left: () => number, wait = true, frame?: Frame) {
  try {
    await enterFrames(p, t, left, wait)
  } catch (e) {
    // A missing frame is a broken target: the editor offers to repair it.
    if (frame && !p.isClosed()) frame.matches = 0
    throw e
  }
}
async function enterFrames(p: Page, t: Target, left: () => number, wait: boolean) {
  let root: Root = p
  for (const [i, f] of (t.frame ?? []).entries()) {
    const name = describeFrame(t.frame!.slice(0, i + 1))
    const el = frameElements(root, f)
    const found = wait
      ? await el
          .first()
          .waitFor({ state: 'attached', timeout: left() })
          .then(
            () => true,
            (e) => {
              if (p.isClosed()) throw e
              return false
            },
          )
      : (await el.count()) > 0
    if (!found) throw Error(cap(name) + ' not found. Repair the step in the editor.')
    const n = await el.count()
    if (n > 1)
      throw Error(
        cap(name) + ' matches ' + n + ' frames. Make the frame more specific or repair it.',
      )
    // A lazy frame far from the viewport has no document yet: bring it near to load it.
    await el
      .evaluate(
        (e) =>
          (e as HTMLIFrameElement).loading === 'lazy' && e.scrollIntoView({ block: 'nearest' }),
        undefined,
        { timeout: left() },
      )
      .catch(() => {})
    root = el.contentFrame()
  }
}
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

/** Waits until the target matches, then requires exactly one match. Records the count. */
async function find(p: Page, t: Target, left: () => number, frame?: Frame) {
  await reachFrame(p, t, left, true, frame)
  const el = locate(p, t)
  try {
    await el.first().waitFor({ state: 'attached', timeout: left() })
  } catch (e) {
    if (p.isClosed()) throw e
    if (frame) frame.matches = 0
    throw Error('No element matches ' + describeTarget(t) + '. Repair the step in the editor.')
  }
  const n = await el.count()
  if (frame) frame.matches = n
  if (n > 1)
    throw Error(
      describeTarget(t) +
        ' matches ' +
        n +
        ' elements. Make the target more specific or repair it.',
    )
  return el
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Fields whose values never appear in reports. Same list as the recorder (server/capture.js).
const sensitive =
  'input[type=password],[autocomplete*=password],[autocomplete^=cc-],[autocomplete=one-time-code],[data-private],[data-sensitive]'

/**
 * The text of an uploaded file, whole and by line (lines long enough to redact, at most 50), or
 * nothing for a binary file.
 */
function fileText(bytes: Buffer): string[] {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return []
  }
  if (text.includes('\0')) return []
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= minSecretLength)
  return [...new Set([text.trim(), ...lines.slice(0, 50)])].filter(
    (v) => v.length >= minSecretLength,
  )
}

/** Waits until the target matches exactly `n` elements. Uses Playwright waits, never sleeps. */
async function reachCount(el: Locator, n: number, left: () => number) {
  for (;;) {
    if (n > 0) await el.nth(n - 1).waitFor({ state: 'attached', timeout: left() })
    await el.nth(n).waitFor({ state: 'detached', timeout: left() })
    if ((await el.count()) === n) return
  }
}

/** A field's current value: selected option labels for a select, text for other elements. */
const fieldValue = (e: Element) =>
  e instanceof HTMLSelectElement
    ? [...e.selectedOptions].map((o) => o.label).join('\n')
    : e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement
      ? e.value
      : (e.textContent ?? '')

/** Records a check's expected and actual values on the frame and fails when they differ. */
function report(frame: Frame | undefined, expected: string, actual: string, passed: boolean) {
  if (frame) Object.assign(frame, { expected, actual })
  if (!passed) throw Error(outcome(expected, actual))
}

/**
 * Performs one step within a bounded time. Sets `frame.matches` for element steps, and
 * `frame.expected` and `frame.actual` for checks. Values resolve `{{name}}` references from
 * `vars`. Check request steps read the requests captured so far from `requests`, matched on their
 * unredacted origin and path (`raw`) and shown by their recorded, redacted `url`. A value typed into a sensitive field (a literal Fill value, or one with
 * variables) is added to `secrets`, so evidence recorded from then on redacts it. Returns, for a
 * typed step whose field was classified (`secrets` given), whether that field is sensitive.
 */
export async function perform(
  p: Page,
  s: Step,
  base: string,
  frame?: Frame,
  vars?: Record<string, string>,
  requests?: () => readonly (RequestInfo & { raw?: string })[],
  secrets?: Set<string>,
  saveImage?: (buf: Buffer) => string | undefined,
): Promise<{ sensitive: boolean } | undefined> {
  const deadline = Date.now() + timeouts.step
  const left = () => Math.max(1, deadline - Date.now())
  if (s.action === 'Check screenshot') {
    const expected = '≤ ' + s.value + '% diff'
    if (!s.baseline?.data) {
      report(frame, expected, 'no baseline screenshot', false)
      return
    }
    const mask = await masks(p, secrets ?? new Set())
    if (!mask) {
      if (frame) frame.imageWithheld = true
      report(frame, expected, 'screenshot withheld', false)
      return
    }
    let actualPng: Buffer
    if (s.target === 'page') {
      actualPng = await p.screenshot({ type: 'png', timeout: left(), mask, maskColor: '#c9cdd9' })
    } else {
      let el: Locator
      try {
        el = await find(p, s.target, left, frame)
      } catch (e) {
        if (frame)
          Object.assign(frame, {
            expected,
            actual: frame.matches ? frame.matches + ' elements' : 'no element',
          })
        throw e
      }
      actualPng = await el.screenshot({ type: 'png', timeout: left(), mask, maskColor: '#c9cdd9' })
    }
    const baselineBuf = Buffer.from(s.baseline.data, 'base64')
    const cmp = compareScreenshots(baselineBuf, actualPng, Number(s.value))
    if (frame && saveImage) {
      frame.image = saveImage(actualPng)
      frame.baselineImage = saveImage(baselineBuf)
      frame.diffImage = saveImage(cmp.diffPng)
    }
    const sameSize =
      cmp.baselineSize.width === cmp.actualSize.width &&
      cmp.baselineSize.height === cmp.actualSize.height
    const actual =
      cmp.diffPercent +
      '% diff' +
      (sameSize
        ? ''
        : ` (${cmp.actualSize.width}×${cmp.actualSize.height} vs ${cmp.baselineSize.width}×${cmp.baselineSize.height})`)
    report(frame, expected, actual, cmp.passed)
    return
  }
  if (s.action === 'Check request') {
    if (!requests) throw Error('Request checks need request capture')
    for (;;) {
      if (p.isClosed()) throw Error('The browser closed')
      const o = requestOutcome(s, requests(), base)
      if (o.passed || o.settled || Date.now() >= deadline) {
        report(frame, o.expected, o.actual, o.passed)
        return
      }
      // Re-evaluate when any request completes or fails, until the deadline.
      await Promise.race([
        p.waitForEvent('response', { timeout: left() }).catch(() => {}),
        p.waitForEvent('requestfailed', { timeout: left() }).catch(() => {}),
      ])
    }
  }
  if (isPageStep(s)) {
    const url = address(base, s.target)
    if (s.action === 'Open')
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: timeouts.navigation })
    else {
      const seen = () => {
        const u = new URL(p.url())
        return short(u.origin + u.pathname, base)
      }
      const passed = await p.waitForURL(url, { timeout: left() }).then(
        () => true,
        (e) => {
          if (p.isClosed()) throw e
          return false
        },
      )
      report(frame, short(url, base), seen(), passed)
    }
    return
  }
  const value = () => resolve(s.value, vars)
  // Text quoted in a check result: redacted whole first, as quoting may cut a secret short.
  const shown = (text: string) => quote(secrets ? redactText(text, secrets) : text)
  if (s.action === 'Check count') {
    // Count targets may match any number of elements, so the exactly-one rule does not apply. The
    // frame they are in must exist.
    await reachFrame(p, s.target, left, true, frame)
    const el = locate(p, s.target)
    const expected = Number(s.value)
    const passed = await reachCount(el, expected, left).then(
      () => true,
      (e) => {
        if (p.isClosed()) throw e
        return false
      },
    )
    report(frame, String(expected), String(await el.count()), passed)
    return
  }
  let el: Locator
  try {
    el = await find(p, s.target, left, frame)
  } catch (e) {
    if (frame && s.action.startsWith('Check'))
      Object.assign(frame, {
        expected: s.action === 'Check visible' ? 'visible' : quote(s.value),
        actual: frame.matches ? frame.matches + ' elements' : 'no element',
      })
    throw e
  }
  // Typed literals count too; literal options and keys (e.g. Enter) are not secrets.
  const typed =
    s.action === 'Fill'
      ? !!s.value
      : ['Select', 'Press'].includes(s.action) && variablesIn(s.value).length > 0
  let field: { sensitive: boolean } | undefined
  if (secrets && typed) {
    field = {
      sensitive: await el.evaluate((e, q) => !!e.closest(q), sensitive).catch(() => true),
    }
    if (field.sensitive) {
      secrets.add(value())
      for (const name of variablesIn(s.value)) if (vars?.[name]) secrets.add(vars[name])
    }
  }
  switch (s.action) {
    case 'Click':
      await el.click({ timeout: left() })
      break
    case 'Fill':
      await el.fill(value(), { timeout: left() })
      // fill() resolves the target again, so the page may have swapped the field meanwhile. The
      // value counts as typed into a plain field only if the element now focused is the target
      // and is not sensitive; anything else is treated as sensitive.
      if (field && !field.sensitive) {
        const plain = await el
          .evaluate(
            // The focused element of the target's own root, so fields in shadow roots count.
            (e, q) =>
              e === (e.getRootNode() as Document | ShadowRoot).activeElement && !e.closest(q),
            sensitive,
            // Immediate: a target the fill removed is simply not confirmed.
            { timeout: 250 },
          )
          .catch(() => false)
        if (!plain) {
          field.sensitive = true
          secrets!.add(value())
          for (const name of variablesIn(s.value)) if (vars?.[name]) secrets!.add(vars[name])
        }
      }
      break
    case 'Select':
      await el.selectOption(value().split('\n'), { timeout: left() })
      break
    case 'Press':
      await el.press(value(), { timeout: left() })
      break
    case 'Hover':
      // Waits until the element is visible, stable and receives the pointer, then hovers it.
      await el.hover({ timeout: left() })
      break
    case 'Upload file': {
      const file = {
        name: s.file.name,
        mimeType: s.file.type ?? 'application/octet-stream',
        buffer: Buffer.from(s.file.data, 'base64'),
      }
      // A file input (or its label) takes the file directly; any other element must open a
      // file chooser when clicked.
      const input = await el.evaluate((e) => {
        const c = e instanceof HTMLLabelElement ? e.control : e
        return c instanceof HTMLInputElement && c.type === 'file'
      })
      // A page may show the file back (a preview): its text is redacted from evidence from now.
      if (secrets) for (const v of fileText(file.buffer)) secrets.add(v)
      if (input) await el.setInputFiles(file, { timeout: left() })
      else {
        const chooser = p.waitForEvent('filechooser', { timeout: left() })
        chooser.catch(() => {}) // the click may fail first
        await el.click({ timeout: left() })
        await (await chooser).setFiles(file, { timeout: left() })
      }
      break
    }
    case 'Drag': {
      // The destination must match exactly one element too. Its frame path is its own.
      const to = await find(p, s.to, left).catch((e) => {
        throw Error('Drag destination: ' + (e as Error).message)
      })
      await el.dragTo(to, { timeout: left() })
      break
    }
    case 'Check visible': {
      const passed = await el.waitFor({ state: 'visible', timeout: left() }).then(
        () => true,
        () => false,
      )
      report(frame, 'visible', passed ? 'visible' : 'hidden', passed)
      break
    }
    case 'Check text': {
      const expected = value()
      const passed = await el
        .filter({ hasText: new RegExp(escape(expected)) })
        .waitFor({ state: 'attached', timeout: left() })
        .then(
          () => true,
          () => false,
        )
      const actual = await el.innerText({ timeout: 500 }).catch(() => '')
      // The unresolved value keeps variable contents out of the report.
      report(frame, shown(s.value), shown(actual), passed)
      break
    }
    case 'Check value': {
      const expected = value()
      const field = await el.elementHandle({ timeout: left() })
      // Same reading as fieldValue, inlined because page functions cannot share code. Evaluated
      // in the field's own frame: handles cannot cross frames.
      const owner = (await field.ownerFrame()) ?? p.mainFrame()
      const passed = await owner
        .waitForFunction(
          ([e, v]) =>
            (e instanceof HTMLSelectElement
              ? [...e.selectedOptions].map((o) => o.label).join('\n')
              : e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement
                ? e.value
                : (e.textContent ?? '')) === v,
          [field, expected] as const,
          { timeout: left() },
        )
        .then(
          () => true,
          () => false,
        )
      const actual = await el.evaluate(fieldValue).catch(() => '')
      // Variable contents and sensitive fields stay out of the report.
      const hidden =
        variablesIn(s.value).length > 0 || (await el.evaluate((e, q) => e.matches(q), sensitive))
      report(
        frame,
        shown(s.value),
        hidden ? (passed ? shown(s.value) : 'a different value') : shown(actual),
        passed,
      )
    }
  }
  return field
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
  /** Cloud workers: run in a fresh context of this already open browser, which stays open.
   * Without it, the run launches and closes its own browser. */
  shared?: Browser
  /** The run's browser context, closed when the run ends. Set by execute. */
  context?: BrowserContext
  /** Prepares the fresh context before its page opens, e.g. to restrict hosts. */
  prepare?: (context: BrowserContext) => Promise<void>
  /** Extra options for the fresh context, e.g. an egress proxy. */
  contextOptions?: BrowserContextOptions
  /** Awaited before each enabled step executes, e.g. to record durably that execution began. */
  beforeStep?: (s: Step) => Promise<void>
  /** Secret values (e.g. resolved cloud secrets) redacted from all evidence and masked in
   * screenshots. Values typed into sensitive fields are added while the run executes. */
  secrets?: string[]
  /** Response body excerpts, off by default: only requests whose URL (origin and path, relative
   * to the environment URL or absolute) starts with one of `urls`, approved explicitly for this
   * run, keep a redacted text excerpt of at most `maxChars` (default 1000, at most 4000). */
  bodyExcerpts?: BodyExcerpts
}

/**
 * Evidence budget of one attempt in bytes: screenshots, request records and body excerpts. Optional
 * evidence stops at `cap - reserve`: approved excerpts are dropped first (past 80% of that), then
 * screenshots are taken every other step (past 90%), then none. Request records stop at
 * `cap - reserve / 2`. The rest is for the failed step's screenshot, so it is always kept.
 */
export const budget = { cap: evidenceCap, reserve: failureReserve }
/** Bytes a request record may take once saved (URL plus every other field at its longest). */
const recordCost = (url: string) => url.length + 360

// Form fields are always masked in screenshots, in every frame, and so are sensitive elements.
const masked = 'input, textarea, [contenteditable=true], ' + sensitive
// Content whose text cannot be inspected, masked whole once the run has known secrets.
const opaque = 'canvas, embed, object'

/**
 * Screenshot masks: form fields, sensitive elements and any text showing a secret, in every
 * frame, and canvases and embedded objects once there are secrets. Undefined when safe masking
 * cannot be established: a frame cannot be inspected, or a secret still shows in visible text
 * outside every mask (e.g. broken by a space, which no text match finds). The image is then
 * withheld.
 */
async function masks(p: Page, secrets: Set<string>) {
  const values = [...secrets].filter((v) => v.trim().length >= minSecretLength)
  const flat = values.map((v) => v.replace(/\s+/g, '').toLowerCase())
  const list: Locator[] = []
  for (const f of p.frames()) {
    let cover = f.locator(masked)
    for (const v of values) cover = cover.or(f.getByText(v))
    if (values.length) cover = cover.or(f.locator(opaque))
    list.push(cover)
    if (!values.length) continue
    // Visible text outside the masked elements, without whitespace. No named helpers: page
    // functions cannot reference code outside them.
    const exposed = await cover
      .evaluateAll((els, vs) => {
        const skip = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']
        const walk = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT)
        let text = ''
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const parent = n.parentElement
          if (!parent || skip.includes(parent.tagName) || !parent.checkVisibility()) continue
          if (!els.some((e) => e.contains(n))) text += (n as Text).data
        }
        text = text.replace(/\s+/g, '').toLowerCase()
        return vs.some((v) => text.includes(v))
      }, flat)
      .catch(() => true)
    if (exposed) return undefined
  }
  return list
}
export async function execute(r: Run, ctrl: Control, dir: string, persist: () => void) {
  // Step active for new requests: -1 is setup, frames.length after the loop is teardown.
  let i = -1,
    bytes = 0,
    closing = false
  // Evidence left out under the budget, counted on the run and on the step it belonged to.
  const optional = budget.cap - budget.reserve
  function drop(kind: keyof Dropped, step = i) {
    r.dropped ??= { images: 0, excerpts: 0, requests: 0 }
    r.dropped[kind]++
    r.truncated = true
    const f = r.frames[step]
    if (f && kind === 'excerpts') f.excerptsOmitted = (f.excerptsOmitted ?? 0) + 1
    if (f && kind === 'requests') f.requestsOmitted = (f.requestsOmitted ?? 0) + 1
    if (f && kind === 'images') f.imageOmitted = true
  }
  const pending = new Map<Request, RequestInfo>()
  // Unredacted origin and path of each recorded request, in memory only, for Check request.
  const rawUrls = new WeakMap<RequestInfo, string>()
  const seen = new Set<string>()
  // Everything recorded below is redacted as it is recorded (server/redact.ts).
  const secrets = new Set(ctrl.secrets?.filter(Boolean))
  const caseInfo = r.caseInfo
  if (caseInfo && ctrl.variables)
    for (const name of variablesIn(...r.test.steps.filter((s) => !s.disabled).map((s) => s.value)))
      if (Object.hasOwn(ctrl.variables, name) && ctrl.variables[name])
        secrets.add(ctrl.variables[name])
  const clean = (text: string) => redactText(text, secrets)
  // Steps execute from `test`; the run saves only a redacted snapshot of it, rescrubbed on every
  // save as secrets become known, with the IDs of the steps redaction changed. Literal Fill values
  // are withheld until typed into a field classified as not sensitive (`shown`).
  let test = r.test
  const shown = new Set<string>()
  const save = () => {
    const saved = snapshot(test, secrets, shown)
    if (caseInfo) r.caseInfo = redactCaseInfo(caseInfo, test.steps, secrets, shown)
    r.test = saved.test
    r.redactedSteps = saved.redactedSteps
    persist()
  }
  const excerpts: Promise<void>[] = []
  // Approved responses; those left without an excerpt or a reason get one when the run ends.
  const approvedSeen = new Set<RequestInfo>()
  const start = performance.now(),
    now = () => Math.round(performance.now() - start)
  try {
    // The runner consumes the same validated definition the editor saves.
    const { steps } = (test = { ...test, ...parseDefinition(test) })
    r.status = 'Running'
    save()
    const approved = (ctrl.bodyExcerpts?.urls ?? []).map((u) => redactUrl(address(r.env.url, u)))
    const contextOptions: BrowserContextOptions = {
      viewport: { width: 1100, height: 680 },
      // Requests a service worker serves bypass routing, so shared (cloud) workers block them to
      // keep the host allow list complete.
      ...(ctrl.shared ? { serviceWorkers: 'block' as const } : {}),
      timezoneId: caseInfo?.timeZone ?? r.env.timeZone,
      ...ctrl.contextOptions,
    }
    // Local runs open the browser and profile chosen in Settings; cloud workers share one browser.
    const opened = ctrl.shared ? undefined : await openBrowser({ args: runArgs }, contextOptions)
    if (opened) ctrl.browser = opened.browser
    const browser = opened?.browser ?? ctrl.shared!
    const { name, version, profile } = describeBrowser(browser)
    r.browser = { name, version, ...(profile ? { profile } : {}) }
    if (ctrl.cancel) return
    const context = (ctrl.context = opened?.context ?? (await browser.newContext(contextOptions)))
    await ctrl.prepare?.(context)
    const p = opened ? await opened.page() : await context.newPage()
    p.setDefaultTimeout(timeouts.step)
    p.on('request', (req) => {
      const url = redactUrl(req.url(), secrets)
      if (r.requests.length >= 2000 || bytes + recordCost(url) > budget.cap - budget.reserve / 2)
        return drop('requests')
      bytes += recordCost(url)
      const row: RequestInfo = {
        id: r.requests.length,
        url,
        start: now(),
        method: req.method(),
        origin: i,
        type: req.resourceType(),
      }
      pending.set(req, row)
      r.requests.push(row)
      try {
        const u = new URL(req.url())
        rawUrls.set(row, u.origin + u.pathname)
      } catch {}
    })
    p.on('response', (res) => {
      const item = pending.get(res.request())
      if (!item) return
      // Headers received. Chromium may never report the body finished if the page leaves it unread.
      item.end = now()
      item.status = res.status()
      const len = Number(res.headers()['content-length'])
      if (len >= 0) item.bytes = len
      if (approved.some((a) => item.url.startsWith(a))) {
        const type = res.headers()['content-type'] ?? ''
        // The media type alone (a valid token only), so the report can say why an excerpt is
        // missing. Only approved requests carry it, so it is not part of recordCost.
        const raw = type.split(';')[0].trim()
        const media = raw.toLowerCase()
        const clean = redactText(raw, secrets) === raw && redactText(media, secrets) === media
        if (/^[\w.+-]{1,50}\/[\w.+-]{1,50}$/.test(media) && clean) item.contentType = media
        bytes += (item.contentType?.length ?? 0) + 60
        approvedSeen.add(item)
        if (!excerptable(type)) item.excerptWithheld = 'type'
      }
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
        if (failure) item.failure = clean(failure).slice(0, 200)
      }
    }
    /** A redacted excerpt of an approved response body (Control.bodyExcerpts). */
    async function bodyExcerpt(req: Request, item: RequestInfo) {
      const res = await req.response()
      if (!res) return
      const type = res.headers()['content-type'] ?? ''
      if (!excerptable(type)) return
      const body = (await res.body()).subarray(0, 64 * 1024).toString('utf8')
      const text = excerpt(body, type, secrets, ctrl.bodyExcerpts?.maxChars)
      if (text === undefined) return
      // Optional: the first evidence dropped as the attempt nears its cap.
      const size = Buffer.byteLength(JSON.stringify(text))
      if (bytes + size > optional * 0.8) {
        item.excerptWithheld = 'size'
        return drop('excerpts', item.origin)
      }
      bytes += size
      item.excerpt = text
    }
    // The body is read once the request finished; Chromium never reports that for a body the page
    // leaves unread, and reading it before would wait forever.
    p.on('requestfinished', (req) => {
      const item = pending.get(req)
      finish(req)
      if (item && approved.some((a) => item.url.startsWith(a)) && !item.excerptWithheld)
        excerpts.push(bodyExcerpt(req, item).catch(() => {}))
    })
    p.on('requestfailed', (req) => finish(req, req.failure()?.errorText || 'Failed'))
    if (ctrl.capture === false)
      for (const e of ['request', 'response', 'requestfinished', 'requestfailed'] as const)
        p.removeAllListeners(e)
    for (const s of steps) {
      // Disabled steps are reported as skipped, keeping one frame per step, and never pause.
      if (s.disabled) {
        if (ctrl.cancel) break
        i = r.frames.length
        r.frames.push({ step: s.id, start: now(), end: now(), skipped: true })
        save()
        // Run to here a disabled step: pause after it. Step continues to the next enabled step.
        if (s.id === ctrl.through) {
          ctrl.once = false
          ctrl.paused = true
        }
        continue
      }
      // Breakpoint: pause before this step. Step or resume then executes it.
      if (ctrl.breakpoints?.has(s.id)) ctrl.paused = true
      if (ctrl.paused) {
        r.status = 'Paused'
        save()
        while (ctrl.paused && !ctrl.cancel) await new Promise((resolve) => setTimeout(resolve, 80))
        r.status = 'Running'
      }
      if (ctrl.cancel) break
      await ctrl.beforeStep?.(s)
      if (ctrl.cancel) break
      i = r.frames.length
      const frame: Frame = { step: s.id, start: now(), end: 0 }
      r.frames.push(frame)
      save()
      try {
        const requests = () => r.requests.map((q) => ({ ...q, raw: rawUrls.get(q) }))
        const savePng =
          ctrl.capture === false
            ? undefined
            : (buf: Buffer) => {
                const hash = createHash('sha256').update(buf).digest('hex') + '.png'
                if (seen.has(hash)) return hash
                if (bytes + buf.length <= budget.cap) {
                  writeFileSync(join(dir, hash), buf)
                  seen.add(hash)
                  bytes += buf.length
                  return hash
                }
                drop('images')
                return undefined
              }
        const field = await perform(
          p,
          s,
          r.env.url,
          frame,
          ctrl.variables,
          requests,
          secrets,
          savePng,
        )
        if (s.action === 'Fill' && field && !field.sensitive) shown.add(s.id)
      } catch (e) {
        if (!ctrl.cancel) frame.error = clean((e as Error).message.split('\n')[0]).slice(0, 300)
      }
      if (frame.expected !== undefined) frame.expected = clean(frame.expected)
      if (frame.actual !== undefined) frame.actual = clean(frame.actual)
      frame.end = now()
      if (ctrl.cancel) {
        frame.interrupted = true
        break
      }
      // Near the cap, screenshots after passing steps are taken every other step. The failed
      // step's screenshot may use the reserve, retried at a lower quality if it does not fit.
      if (frame.image || frame.imageWithheld) {
        // Check screenshot already saved its actual, baseline and diff PNGs.
      } else if (
        ctrl.capture !== false &&
        !frame.error &&
        bytes > optional * 0.9 &&
        r.frames[i - 1]?.image
      )
        drop('images')
      else if (ctrl.capture !== false)
        try {
          const mask = await masks(p, secrets)
          if (!mask) frame.imageWithheld = true
          else
            for (const quality of frame.error ? [62, 30] : [62]) {
              const img = await p.screenshot({
                type: 'jpeg',
                quality,
                timeout: 2000,
                mask,
                maskColor: '#c9cdd9',
              })
              const hash = createHash('sha256').update(img).digest('hex') + '.jpg'
              if (seen.has(hash)) frame.image = hash
              else if (bytes + img.length <= (frame.error ? budget.cap : optional)) {
                writeFileSync(join(dir, hash), img)
                seen.add(hash)
                bytes += img.length
                frame.image = hash
              }
              if (frame.image) break
            }
          if (mask && !frame.image) drop('images')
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
    r.error = clean((e as Error).message.split('\n')[0])
    r.status = 'Failed'
  } finally {
    i = r.frames.length
    await Promise.allSettled(excerpts)
    closing = true
    await ctrl.context?.close().catch(() => {})
    if (!ctrl.shared) await ctrl.browser?.close().catch(() => {})
    for (const item of pending.values()) if (item.end === undefined) item.interrupted = true
    // E.g. a body the page never read: Chromium never reports it finished, so it was not kept.
    for (const item of approvedSeen)
      if (item.excerpt === undefined && !item.excerptWithheld) item.excerptWithheld = 'unavailable'
    if (ctrl.cancel) {
      r.status = 'Cancelled'
      delete r.error
    }
    r.duration = now()
    save()
  }
}
const script = (name: string) => join(process.cwd(), 'server', name)
/**
 * Live recorder state. While `paused`, nothing is captured. `base` is the environment URL.
 * `place` says where the editor inserts the captured steps. `failed` is set when the replay before
 * recording stopped at a step: the window stays open, paused, at the state before that step.
 */
export type Recorder = {
  paused?: boolean
  base?: string
  place?: RecordPlace
  failed?: ReplayFailure
}
/** Open target for `url`: relative to the environment when inside it, absolute otherwise. */
export function relative(url: string, base?: string) {
  const root = base && (base.endsWith('/') ? base : base + '/')
  if (!root || !url.startsWith(root)) return url
  const rest = url.slice(root.length)
  return !rest ? '.' : /^[^/?#]*:/.test(rest) ? './' + rest : rest
}
/** Record from step N: replay the enabled steps before `index` on `base`, then capture. */
export type RecordFrom = {
  base: string
  steps: Step[]
  index: number
  vars?: Record<string, string>
}
/**
 * Opens a recorder window and appends each captured step to `steps`. Without `from` it opens `url`.
 * With `from` it first replays the earlier steps like Show in browser (resolving variables, so they
 * may change application data) and captures only what the tester does afterwards. A replay step
 * that fails leaves the window open and paused before it, with `ctrl.failed` set.
 */
export async function record(
  url: string,
  steps: Step[],
  done: () => void,
  headless = false,
  ctrl: Recorder = {},
  timezoneId?: string,
  from?: RecordFrom,
) {
  const { browser, page } = await openBrowser(
    { headless },
    { timezoneId, viewport: { width: 1100, height: 680 } },
  )
  try {
    let p: Page
    if (from)
      try {
        p = await replay(page, from.base, from.steps, from.index, 'recording started', from.vars)
      } catch (e) {
        if (!(e instanceof ReplayError)) throw e
        p = await page()
        ctrl.paused = true
        ctrl.failed = { step: from.steps[e.index].id, index: e.index, error: e.message }
      }
    else p = await page()
    // Room for the steps already in the test: a definition holds at most 200.
    const room = 200 - (from?.steps.length ?? 0)
    // Steps already in `steps` before recording, which are never replaced.
    const recorded = steps.length
    // Sync pause state into every frame so the right-click evaluation menu yields to the native
    // browser context menu while paused.
    let paused = !!ctrl.paused
    const syncFramePaused = (f: PageFrame) =>
      void f
        .evaluate((x) => {
          ;(window as unknown as { __mellowPaused?: boolean }).__mellowPaused = x
        }, paused)
        .catch(() => {})
    const syncPaused = () => {
      for (const f of p.frames()) syncFramePaused(f)
    }
    Object.defineProperty(ctrl, 'paused', {
      configurable: true,
      enumerable: true,
      get: () => paused,
      set: (v: boolean) => {
        paused = !!v
        syncPaused()
      },
    })
    // Navigating while paused leaves the page somewhere the recorded steps never went:
    // the first step after resuming opens that page so the test replays from there.
    let moved = false
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame() && ctrl.paused) moved = true
      syncFramePaused(f)
    })
    // Steps from child frames wait for their frame path; the queue keeps them in event order.
    let queue = Promise.resolve()
    await p.exposeBinding('mellowStep', ({ frame }, data: unknown) => {
      queue = queue
        .then(async () => {
          if (ctrl.paused || steps.length + +moved >= room) return
          const parsed = stepDraft.safeParse(data)
          if (!parsed.success) return
          let draft = parsed.data
          if (draft.action === 'Check URL') {
            draft = {
              action: 'Check URL',
              target: relative(p.mainFrame().url(), ctrl.base),
              value: '',
            }
          } else if (draft.action === 'Check screenshot' && draft.target === 'page') {
            // Page screenshot always targets the top viewport, even when invoked from a child frame.
          } else if (frame !== p.mainFrame()) {
            const path = await framePath(frame).catch(() => undefined)
            if (!path || isPageStep(draft) || typeof draft.target === 'string') return
            draft = { ...draft, target: { ...draft.target, frame: path } }
            // A drag recorded in a frame drops in that same frame.
            if (draft.action === 'Drag') draft = { ...draft, to: { ...draft.to, frame: path } }
          }
          // Capture the baseline PNG live when a Check screenshot step is recorded without one.
          if (draft.action === 'Check screenshot' && !draft.baseline) {
            const mask = await masks(p, new Set())
            if (!mask) return
            const buf =
              draft.target === 'page'
                ? await p.screenshot({ type: 'png', timeout: 5000, mask, maskColor: '#c9cdd9' })
                : await locate(p, draft.target)
                    .first()
                    .screenshot({ type: 'png', timeout: 5000, mask, maskColor: '#c9cdd9' })
            if (buf.length > maxScreenshotBytes) return
            const { width, height } = pngDimensions(buf)
            draft = {
              ...draft,
              baseline: { width, height, size: buf.length, data: buf.toString('base64') },
            }
          }
          // An upload whose chooser a click opened replaces that click's recorded step.
          const last = steps.at(-1)
          if (
            draft.action === 'Upload file' &&
            (data as { opened?: unknown }).opened === true &&
            steps.length > recorded &&
            last?.action === 'Click' &&
            JSON.stringify(last.target) === JSON.stringify(draft.target)
          )
            steps.pop()
          if (moved)
            steps.push(
              createStep({
                action: 'Open',
                target: relative(p.mainFrame().url(), ctrl.base),
                value: '',
              }),
            )
          moved = false
          steps.push(createStep(draft))
        })
        .catch(() => {})
      return queue
    })
    p.on('close', () => void browser.close())
    browser.on('disconnected', done)
    if (from) {
      // A field the replay filled fires its change event when the tester first clicks elsewhere.
      // Leave it before capturing so that change is not recorded as a new step.
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await pageScripts(p, ['locator.js', 'capture.js'])
      syncPaused()
    } else {
      await p.addInitScript({ path: script('locator.js') })
      await p.addInitScript({ path: script('capture.js') })
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: timeouts.navigation })
      syncPaused()
    }
    return browser
  } catch (e) {
    await browser.close()
    throw e
  }
}

/**
 * `work`'s result, or undefined when it fails or takes longer than `ms`. Evaluating in a frame
 * that has no document yet (e.g. a lazy frame far from the viewport) waits until it has one.
 */
const within = <T>(work: Promise<T>, ms = 500) =>
  Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((done) => setTimeout(done, ms)),
  ])

/**
 * In-page scripts, in every frame. highlight.js draws target overlays; picker.js and capture.js
 * need locator.js.
 */
async function pageScripts(p: Page, names: string[]) {
  for (const name of names) {
    await p.addInitScript({ path: script(name) })
    const source = readFileSync(script(name), 'utf8')
    await p.evaluate(source)
    // A child frame that is still loading or goes away gets the script from addInitScript.
    await Promise.all(
      p
        .frames()
        .slice(1)
        .map((f) => within(f.evaluate(source))),
    )
  }
}

/**
 * The frame path from the page to `f`, outermost first, preferring a frame element's unique
 * `name`, then unique `title`, then a unique `src` pattern, then its position among the parent
 * document's frames. Undefined for the main frame.
 */
export async function framePath(f: PageFrame): Promise<FrameRef[] | undefined> {
  const path: FrameRef[] = []
  for (
    let child = f, parent = f.parentFrame();
    parent;
    child = parent, parent = parent.parentFrame()
  ) {
    const el = await child.frameElement()
    // The parent document's frame elements, read in the page. Page functions cannot define
    // named helpers, so the choice is made here.
    const { frames, at, origin, base } = await el.evaluate((node) => {
      const all = [...(node as Element).ownerDocument.querySelectorAll('iframe, frame')]
      return {
        frames: all.map((x) => ({
          name: x.getAttribute('name') ?? '',
          title: x.getAttribute('title') ?? '',
          src: x.getAttribute('src') ?? '',
        })),
        at: all.indexOf(node as Element),
        origin: location.origin,
        base: document.baseURI,
      }
    })
    const own = frames[at]
    if (!own) throw Error('Frame element not found in its parent')
    // Matched as the runner matches: whole name or title, or src containing the pattern. The
    // pattern must match this frame itself, and no other.
    const matches = (x: (typeof frames)[number], key: 'name' | 'title' | 'src', v: string) =>
      key === 'src' ? x.src.includes(v) : x[key] === v
    const unique = (key: 'name' | 'title' | 'src', v: string) =>
      matches(own, key, v) && frames.filter((x) => matches(x, key, v)).length === 1
    // Only web addresses without credentials, as the browser resolves them: a data: or other
    // source may embed the frame's whole content. Saved without query or fragment; same-origin
    // absolute sources keep only their path, so they match in every environment.
    let src = ''
    try {
      const u = new URL(own.src, base)
      if (/^https?:$/.test(u.protocol) && !u.username && !u.password) {
        const bare = own.src.replace(/[?#].*$/s, '').trim()
        src = !/^(https?:)?[\\/]{2}/i.test(bare)
          ? bare
          : u.origin === origin
            ? u.pathname
            : u.origin + u.pathname
      }
    } catch {}
    // Names with long numbers or IDs are generated, so not stable. Values saved trimmed must be the
    // exact attribute value to match it again.
    const exact = (v: string) => !!v && v === v.trim()
    const ref: FrameRef =
      exact(own.name) && !/\d{3,}|^\d|^[a-f0-9-]{16,}$/i.test(own.name) && unique('name', own.name)
        ? { by: 'name', value: own.name }
        : exact(own.title) && own.title.length <= 120 && unique('title', own.title)
          ? { by: 'title', value: own.title }
          : src && src !== '/' && src.length <= 300 && unique('src', src)
            ? { by: 'src', value: src }
            : { by: 'index', value: String(at) }
    path.unshift(frameRef.parse(ref))
  }
  return path.length ? path : undefined
}

type Overlay = { mellowHighlight?: { highlight(e: Element[], name?: string): number } }
/**
 * Highlights every element the target matches in an open browser page and returns the count,
 * labelled with `name` (e.g. `Step 3`). No target clears the highlight. Adds the overlay script
 * first when the page does not have it yet (e.g. the recorder window).
 */
export async function showTarget(p: Page, t: Target | undefined, name?: string) {
  if (!(await p.evaluate(() => !!(window as Overlay).mellowHighlight)))
    await pageScripts(p, ['highlight.js'])
  // Each frame draws its own overlay: clear them all, then draw in the target's frame.
  await Promise.all(
    p
      .frames()
      .map((f) => within(f.evaluate(() => (window as Overlay).mellowHighlight?.highlight([])))),
  )
  if (!t) return 0
  const shown = await reachFrame(p, t, () => 1000, false).then(
    async () =>
      // A frame scrolled into view to load gets a moment to do so.
      (await within(
        locate(p, t).evaluateAll(
          (els, text) => (window as Overlay).mellowHighlight!.highlight(els, text),
          name,
        ),
        timeouts.step,
      )) ?? 0,
    () => 0,
  )
  // Nothing matched: the page's banner says so.
  if (!shown && name)
    await p.evaluate((text) => (window as Overlay).mellowHighlight!.highlight([], text), name)
  return shown
}
/** Highlights every element the target matches in the picker page. */
export const preview = (p: Page, t: Target) => showTarget(p, t)

/** A replayed step failed. `index` is its position in the replayed steps. */
class ReplayError extends Error {
  constructor(
    message: string,
    readonly index: number,
  ) {
    super(message)
  }
}

/**
 * Opens a page at the state before `steps[index]`: the environment start page when the test does
 * not begin with Open, then every earlier enabled step. Earlier steps may change application data.
 * A failing step throws a ReplayError naming its position.
 */
async function replay(
  page: () => Promise<Page>,
  base: string,
  steps: Step[],
  index: number,
  what: string,
  vars?: Record<string, string>,
) {
  const p = await page()
  p.setDefaultTimeout(timeouts.step)
  if (steps[0]?.action !== 'Open')
    await p.goto(address(base, '.'), {
      waitUntil: 'domcontentloaded',
      timeout: timeouts.navigation,
    })
  for (const [i, earlier] of steps.slice(0, index).entries())
    // Request checks only read captured requests, which a replay does not record.
    if (!earlier.disabled && earlier.action !== 'Check request')
      try {
        await perform(p, earlier, base, undefined, vars)
      } catch (e) {
        throw new ReplayError(
          'Step ' + (i + 1) + ' failed before ' + what + ': ' + (e as Error).message.split('\n')[0],
          i,
        )
      }
  return p
}

/**
 * Opens a browser at the state before `steps[index]` by replaying the earlier steps, then lets the
 * tester pick an element. With `index` equal to `steps.length` it replays every step so the tester
 * can pick an element for a new check. Picks update `state` with candidate targets and preview the
 * preferred one. Nothing is saved here: the editor saves a choice only after the tester confirms it.
 */
export async function openPicker(
  base: string,
  steps: Step[],
  index: number,
  state: PickerState,
  done: () => void,
  headless = false,
  vars?: Record<string, string>,
  timezoneId?: string,
) {
  const s = steps[index]
  if (index !== steps.length && (!s || isPageStep(s)))
    throw Error('Choose a step that targets an element')
  const { browser, page } = await openBrowser(
    { headless },
    { timezoneId, viewport: { width: 1100, height: 680 } },
  )
  try {
    const p = await replay(page, base, steps, index, 'the picker opened', vars)
    let latest = 0
    await p.exposeBinding('mellowPicked', async ({ frame }, raw: unknown, sample: unknown) => {
      if (!Array.isArray(raw)) return
      const pick = ++latest
      // Elements picked in a child frame get its frame path.
      const path = frame === p.mainFrame() ? undefined : await framePath(frame).catch(() => null)
      if (path === null) return
      const candidates: Candidate[] = []
      for (const c of raw.slice(0, 6)) {
        const parsed = target.safeParse(path ? { ...(c as object), frame: path } : c)
        // Text is what a Check text step verifies, so it makes a poor target for one.
        if (!parsed.success || (s?.action === 'Check text' && parsed.data.by === 'text')) continue
        const matches = await locate(p, parsed.data)
          .count()
          .catch(() => 0)
        candidates.push({ ...parsed.data, matches })
      }
      if (pick !== latest || !candidates.length) return
      const unique = candidates.findIndex((c) => c.matches === 1)
      const read = sample && typeof sample === 'object' ? (sample as Record<string, unknown>) : {}
      Object.assign(state, {
        status: 'picked',
        candidates,
        choice: Math.max(0, unique),
        sample: {
          text: typeof read.text === 'string' ? read.text.slice(0, 500) : '',
          value: typeof read.value === 'string' ? read.value.slice(0, 4000) : undefined,
        },
      })
      await preview(p, candidates[state.choice!]).catch(() => {})
    })
    await pageScripts(p, ['locator.js', 'highlight.js', 'picker.js'])
    p.on('close', () => void browser.close())
    browser.on('disconnected', done)
    state.status = 'ready'
    return { browser, page: p }
  } catch (e) {
    await browser.close()
    throw e
  }
}

/**
 * Editor "Show in browser": a browser at the state before `steps[index]`, replayed like the picker,
 * where the editor highlights the selected step's target. Nothing is picked or saved.
 */
export async function openInspector(
  base: string,
  steps: Step[],
  index: number,
  done: () => void,
  headless = false,
  vars?: Record<string, string>,
  timezoneId?: string,
) {
  if (!steps[index]) throw Error('Choose a step')
  const { browser, page } = await openBrowser(
    { headless },
    { timezoneId, viewport: { width: 1100, height: 680 } },
  )
  try {
    const p = await replay(page, base, steps, index, 'the browser opened', vars)
    await pageScripts(p, ['highlight.js'])
    await p.evaluate(() =>
      (
        window as unknown as { mellowHighlight: { message(t: string): void } }
      ).mellowHighlight.message('Vesper · Select a step in the editor to show its target here'),
    )
    p.on('close', () => void browser.close())
    browser.on('disconnected', done)
    return { browser, page: p }
  } catch (e) {
    await browser.close()
    throw e
  }
}
