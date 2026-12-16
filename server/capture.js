;(() => {
  // Values typed into these fields never leave the page: they are recorded as `{{name}}` variable
  // references, resolved from the environment at run time. Mark other fields with data-sensitive.
  const sensitive =
    'input[type=password],[autocomplete*=password],[autocomplete^=cc-],[autocomplete=one-time-code],[data-private],[data-sensitive]'
  // Largest file an Upload file step keeps (maxFileBytes in src/definition.ts).
  const maxFileBytes = 256 * 1024
  // Typed text that looks like a reference stays literal (see `literal` in src/definition.ts).
  const literal = (text) => text.replaceAll('{{', '\\{{')
  const variable = (el) => {
    const hint = el.name || el.id || el.autocomplete || (el.type === 'password' ? 'password' : '')
    const name = hint
      .replace(/\W+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40)
    return '{{' + (/^[A-Za-z]/.test(name) ? name : 'secret' + (name ? '_' + name : '')) + '}}'
  }
  // Preferred target that matches only this element (server/locator.js).
  const targetOf = (el) => window.mellowLocator.target(el)
  const isFile = (el) => el instanceof HTMLInputElement && el.type === 'file'
  // A label's click opens its file input's chooser: the upload is recorded, not the click.
  const opensChooser = (el) => {
    const c = el.closest('label')?.control
    return isFile(el) || isFile(c)
  }

  // Hovers that reveal something. Each entry is a hovered element and what appeared while it was
  // hovered: elements a CSS :hover rule shows, or elements the page added or changed just after.
  // A captured step on a revealed element first records the hovers that revealed it.
  let hovers = []
  let over // { el, at }: the latest hovered element
  const visible = (e) =>
    e.isConnected && e.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  // Properties that hide or show content, for CSS :hover rules.
  const showing = /^(display|visibility|opacity|max-height|height|transform|clip|clip-path)$/
  let rules
  /** [trigger selector, revealed selector] for CSS rules like `nav li:hover > ul { display: block }`. */
  function hoverRules() {
    if (rules) return rules
    rules = []
    const walk = (list) => {
      for (const rule of list) {
        if (rule.cssRules) walk(rule.cssRules)
        if (!rule.selectorText || !rule.style) continue
        if (![...rule.style].some((p) => showing.test(p))) continue
        for (const sel of rule.selectorText.split(',')) {
          const at = sel.lastIndexOf(':hover')
          if (at < 0) continue
          // The compound with :hover ends at the next combinator; content must follow it.
          const rest = sel.slice(at + 6)
          const end = rest.search(/[\s>+~]/)
          if (end < 0 || !rest.slice(end).trim()) continue
          const plain = (s) => s.replaceAll(':hover', '').trim() || '*'
          rules.push([plain(sel.slice(0, at) + rest.slice(0, end)), plain(sel)])
        }
      }
    }
    for (const sheet of document.styleSheets)
      try {
        walk(sheet.cssRules)
      } catch {} // cross-origin sheets cannot be read
    return rules
  }
  // Hovering inside content cannot be what revealed it.
  const inside = (el, revealed) => revealed.some((r) => r.contains(el))
  /**
   * Adds what hovering `h.el` revealed, kept by `key`: the CSS trigger, or the element itself.
   * `h.target` was taken as the pointer entered, before revealed content could change it.
   */
  const remember = (key, h, revealed) => {
    if (!revealed.length) return
    const entry = hovers.find((x) => x.key === key)
    if (!entry) {
      if (!inside(h.el, revealed))
        hovers = [...hovers.slice(-9), { key, el: h.el, target: h.target, revealed }]
      return
    }
    entry.revealed = [...new Set([...entry.revealed, ...revealed])]
    if (!inside(h.el, entry.revealed)) Object.assign(entry, { el: h.el, target: h.target })
  }
  document.addEventListener(
    'mouseover',
    (e) => {
      if (!e.isTrusted || !(e.target instanceof Element)) return
      const el = window.mellowLocator.resolve(e.target)
      // Its target now: page handlers that reveal content (e.g. inside it) run after this one.
      over =
        el === over?.el ? { ...over, at: Date.now() } : { el, at: Date.now(), target: targetOf(el) }
      for (const [trigger, shown] of hoverRules()) {
        let t
        try {
          t = e.target.closest(trigger)
        } catch {
          continue
        }
        if (!t) continue
        const revealed = [...document.querySelectorAll(shown)].filter(
          (x) => x !== t && (t.contains(x) || t.parentElement?.contains(x)) && !x.contains(t),
        )
        remember(t, over, revealed)
      }
    },
    true,
  )
  // What a click or typing changes is its own doing, not the hover's.
  for (const type of ['mousedown', 'keydown', 'input'])
    document.addEventListener(type, () => (over = undefined), true)
  // Content the page adds or shows within a second of a hover, e.g. a menu opened from script.
  // A changed element that contains the hovered one counts only when it is close above it.
  const near = (x, el) => {
    if (!x.contains(el)) return true
    let n = 0
    for (let p = el; p && p !== x; p = p.parentElement) n++
    return n <= 3 && x !== document.body && x !== document.documentElement
  }
  new MutationObserver((records) => {
    if (!over || Date.now() - over.at > 1000) return
    const h = over
    const { el } = h
    const changed = new Set()
    for (const r of records)
      if (r.type === 'childList')
        for (const n of r.addedNodes) n instanceof Element && changed.add(n)
      else if (r.target instanceof Element) {
        changed.add(r.target)
        const controls = r.target.getAttribute('aria-controls')
        if (r.attributeName === 'aria-expanded' && controls)
          for (const id of controls.split(/\s+/)) {
            const x = document.getElementById(id)
            if (x) changed.add(x)
          }
      }
    // After layout, keep what is now visible.
    requestAnimationFrame(() =>
      remember(
        el,
        h,
        [...changed].filter((x) => x !== el && visible(x) && near(x, el)),
      ),
    )
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-expanded', 'aria-hidden'],
  })
  /** Targets of the hovers that revealed `el`, outermost first; forgets them. */
  function hoversFor(el) {
    const needed = new Set()
    const reveals = (h, x) => h.revealed.some((r) => r.contains(x) && !r.contains(h.el))
    for (let more = [el]; more.length;) {
      const found = hovers.filter((h) => !needed.has(h) && more.some((x) => reveals(h, x)))
      found.forEach((h) => needed.add(h))
      more = found.map((h) => h.el)
    }
    const targets = hovers
      .filter((h) => needed.has(h) && h.el.isConnected && visible(h.el))
      .map((h) => h.target)
    hovers = hovers.filter((h) => !needed.has(h))
    return targets
  }
  const hover = (targets) =>
    targets.forEach((target) => window.mellowStep({ action: 'Hover', target, value: '' }))
  const hoverFor = (el) => hover(hoversFor(el))

  // A page script that opens a file chooser from a click (e.g. a styled button calling a hidden
  // input's click()): the upload is recorded on that button, replacing its recorded click.
  let clicked // the latest captured click: { el, target }
  let opener // { input, target } of the click that opened a chooser
  let label // { input, el }: a label clicked to open its input's chooser
  for (const name of ['click', 'showPicker']) {
    const open = HTMLInputElement.prototype[name]
    if (!open) continue
    HTMLInputElement.prototype[name] = function (...args) {
      const e = window.event
      if (this.type === 'file' && e?.type === 'click' && e.isTrusted && clicked?.el === e.target)
        opener = { input: this, target: clicked.target }
      return open.apply(this, args)
    }
  }
  /** The file the tester chose, base64, as an Upload file step's `file`. Undefined when too big. */
  const read = (f) =>
    new Promise((done) => {
      if (f.size > maxFileBytes) return done(undefined)
      const reader = new FileReader()
      reader.onload = () => {
        const url = String(reader.result)
        done({
          name: f.name,
          ...(f.type && { type: f.type }),
          size: f.size,
          data: url.slice(url.indexOf(',') + 1),
        })
      }
      reader.onerror = () => done(undefined)
      reader.readAsDataURL(f)
    })
  async function upload(el) {
    // One file per step: a chooser left with several files (or none) is not recorded.
    if (el.files?.length !== 1) return
    const via = opener?.input === el ? opener.target : undefined
    // What the tester used: the opener's click already recorded the hovers that revealed it.
    const used = via ? undefined : label?.input === el ? label.el : el
    opener = label = undefined
    // An input with several labels has no single label name: use the label the tester clicked.
    const target = via ?? targetOf(used !== el && el.labels.length > 1 ? used : el)
    // Taken now: the page may remove what revealed the trigger once a file is chosen.
    const revealed = used ? hoversFor(used) : []
    const file = await read(el.files[0])
    if (!file) return
    hover(revealed)
    window.mellowStep({ action: 'Upload file', target, value: '', file, opened: !!via })
  }

  const capture = (e) => {
    const el = e.target
    // A file input's files can only be chosen by the tester, or set by a page that forwards a
    // file dropped on it: either change is an upload, even when the page dispatched it.
    if (isFile(el)) return void (e.type === 'change' && upload(el))
    if (!(el instanceof HTMLElement) || !e.isTrusted) return
    if (el.closest('input[type=hidden]')) return
    const entry = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    const fill = entry && !['button', 'submit', 'checkbox', 'radio'].includes(el.type)
    const choice = el.closest('select')
    // Fields and selects record their value on change; everything else records a click.
    if (e.type === 'click' ? fill || choice : !fill && !choice) return
    if (e.type === 'click' && opensChooser(el)) {
      const c = el.closest('label')?.control
      if (isFile(c)) label = { input: c, el }
      return
    }
    const secret = !!el.closest(sensitive)
    if (secret && !fill && !choice) return
    const resolved = window.mellowLocator.resolve(choice || el)
    hoverFor(resolved)
    const target = targetOf(resolved)
    if (e.type === 'click') clicked = { el, target }
    const value = secret
      ? variable(el)
      : choice
        ? literal([...choice.selectedOptions].map((o) => o.label).join('\n'))
        : fill
          ? literal(el.value)
          : ''
    window.mellowStep({ action: choice ? 'Select' : fill ? 'Fill' : 'Click', target, value })
  }
  document.addEventListener('click', capture, true)
  document.addEventListener('change', capture, true)

  // HTML5 drag and drop within this document. Drags made from pointer events alone are not
  // recorded: add a Drag step in the editor.
  let dragged
  document.addEventListener(
    'dragstart',
    (e) => {
      if (!e.isTrusted || !(e.target instanceof Element)) return
      const el = window.mellowLocator.resolve(e.target)
      hoverFor(el)
      dragged = { el, target: targetOf(el) }
    },
    true,
  )
  document.addEventListener(
    'drop',
    (e) => {
      const from = dragged
      dragged = undefined
      if (!from || !e.isTrusted || !(e.target instanceof Element)) return
      const to = window.mellowLocator.resolve(e.target)
      if (to === from.el || from.el.contains(to)) return
      window.mellowStep({ action: 'Drag', target: from.target, value: '', to: targetOf(to) })
    },
    true,
  )
  document.addEventListener('dragend', () => (dragged = undefined), true)
})()
