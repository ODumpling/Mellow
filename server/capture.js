;(() => {
  if (window.__mellowCapture) return
  window.__mellowCapture = true
  const isOwnUi = (el) => el instanceof Element && !!el.closest('mellow-eval-menu')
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
      if (!e.isTrusted || !(e.target instanceof Element) || isOwnUi(e.target)) return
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
    document.addEventListener(
      type,
      (e) => {
        if (!isOwnUi(e.target)) over = undefined
      },
      true,
    )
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
    if (isOwnUi(el)) return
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
      if (!e.isTrusted || !(e.target instanceof Element) || isOwnUi(e.target)) return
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
      if (!from || !e.isTrusted || !(e.target instanceof Element) || isOwnUi(e.target)) return
      const to = window.mellowLocator.resolve(e.target)
      if (to === from.el || from.el.contains(to)) return
      window.mellowStep({ action: 'Drag', target: from.target, value: '', to: targetOf(to) })
    },
    true,
  )
  document.addEventListener('dragend', () => (dragged = undefined), true)

  // Right-click evaluation context menu for recording checks directly in Chrome / Edge / Chromium.
  // Hold Shift + right-click (or pause recording) to open the browser's native context menu.
  const menuHost = document.createElement('mellow-eval-menu')
  const menuRoot = menuHost.attachShadow({ mode: 'open' })
  menuRoot.innerHTML = `<style>
:host{all:initial}
.outline{position:fixed;pointer-events:none;z-index:2147483646;box-sizing:border-box;border:2px dashed #7555e8;background:#7555e81a;border-radius:3px}
.menu{position:fixed;z-index:2147483647;box-sizing:border-box;min-width:232px;max-width:min(320px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow-y:auto;background:#fff;color:#18181b;border:1px solid #e4e4e7;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.18),0 2px 6px rgba(0,0,0,.08);padding:5px;font:500 13px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;user-select:none}
.hdr{padding:5px 9px 6px;font-size:11px;font-weight:600;letter-spacing:.02em;color:#71717a;display:flex;align-items:center;gap:6px}
.dot{width:7px;height:7px;border-radius:50%;background:#7555e8;flex:none}
.item{all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:7px 9px;border-radius:6px;cursor:pointer;color:inherit}
.item:hover,.item:focus-visible{background:#f4f4f5;outline:none}
.item:active{background:#e4e4e7}
.lbl{font-weight:500;white-space:nowrap}
.sub{font-size:11.5px;color:#71717a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:155px;font-weight:400}
.sep{height:1px;background:#e4e4e7;margin:4px 5px}
.ftr{padding:5px 9px 3px;font-size:11px;color:#a1a1aa}
.toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#1d1b2e;color:#fff;padding:8px 14px;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.32);font:600 13px/1.3 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;pointer-events:none;white-space:nowrap;max-width:90vw;overflow:hidden;text-overflow:ellipsis}
@media (prefers-color-scheme:dark){
  .menu{background:#1f1f24;color:#f4f4f5;border-color:#34343c;box-shadow:0 12px 32px rgba(0,0,0,.5)}
  .hdr{color:#a1a1aa}
  .item:hover,.item:focus-visible{background:#2d2d35}
  .item:active{background:#3a3a45}
  .sub{color:#a1a1aa}
  .sep{background:#34343c}
  .ftr{color:#71717a}
}
</style><div class="outline" hidden></div><div class="menu" role="menu" aria-label="Add evaluation" hidden></div><div class="toast" role="status" aria-live="polite" hidden></div>`
  const outlineEl = menuRoot.querySelector('.outline')
  const menuEl = menuRoot.querySelector('.menu')
  const toastEl = menuRoot.querySelector('.toast')
  let menuOpen = false
  let swallowClick = false
  let toastTimer
  const mountMenu = () => {
    if (!menuHost.isConnected && document.documentElement) document.documentElement.append(menuHost)
  }
  const closeMenu = () => {
    if (!menuOpen) return
    menuOpen = false
    menuEl.hidden = true
    outlineEl.hidden = true
    menuEl.textContent = ''
  }
  const showToast = (text) => {
    mountMenu()
    toastEl.textContent = text
    toastEl.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastEl.hidden = true
    }, 1800)
  }
  const shorten = (s, max = 28) => (s.length > max ? s.slice(0, max - 1) + '…' : s)
  const valueField = (raw, el) => {
    const f =
      raw.closest('input, textarea, select') ||
      (el.matches('input, textarea, select')
        ? el
        : el instanceof HTMLLabelElement &&
            el.control &&
            el.control.matches('input, textarea, select')
          ? el.control
          : null)
    if (!f || f.closest(sensitive)) return null
    if (
      f instanceof HTMLInputElement &&
      ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden'].includes(f.type)
    )
      return null
    return f
  }
  const readFieldValue = (f) =>
    f instanceof HTMLSelectElement
      ? [...f.selectedOptions].map((o) => o.label).join('\n')
      : f.value
  const openEvalMenu = (e) => {
    if (!e.isTrusted || e.shiftKey || window.__mellowPaused) {
      closeMenu()
      return
    }
    if (isOwnUi(e.target)) return
    const raw = e.target instanceof Element ? e.target : null
    const el = raw ? window.mellowLocator.resolve(raw) : null
    const hasEl = !!el && el !== document.body && el !== document.documentElement
    const items = []
    if (hasEl) {
      items.push({
        label: 'Check visible',
        run: () => {
          hoverFor(el)
          window.mellowStep({ action: 'Check visible', target: targetOf(el), value: '' })
          showToast('Added: Check visible')
        },
      })
      const isControl = el.matches('input, textarea, select')
      if (!isControl && !el.closest(sensitive)) {
        const rawText = (el instanceof HTMLElement ? el.innerText : el.textContent || '').trim()
        const snippet =
          rawText
            .split('\n')
            .map((l) => l.trim())
            .find(Boolean)
            ?.slice(0, 160) || ''
        if (snippet) {
          items.push({
            label: 'Check text',
            sub: '“' + shorten(snippet) + '”',
            run: () => {
              hoverFor(el)
              window.mellowStep({
                action: 'Check text',
                target: window.mellowLocator.target(el, { text: false }),
                value: literal(snippet),
              })
              showToast('Added: Check text “' + shorten(snippet, 40) + '”')
            },
          })
        }
      }
      const field = valueField(raw, el)
      if (field) {
        const val = readFieldValue(field)
        items.push({
          label: 'Check value',
          sub: val ? '“' + shorten(val) + '”' : '(empty)',
          run: () => {
            hoverFor(field)
            window.mellowStep({
              action: 'Check value',
              target: targetOf(field),
              value: literal(val),
            })
            showToast('Added: Check value ' + (val ? '“' + shorten(val, 40) + '”' : '(empty)'))
          },
        })
      }
      items.push({
        label: 'Check count',
        sub: '1',
        run: () => {
          hoverFor(el)
          window.mellowStep({ action: 'Check count', target: targetOf(el), value: '1' })
          showToast('Added: Check count (1)')
        },
      })
      items.push({
        label: 'Check screenshot',
        sub: 'element',
        run: () => {
          hoverFor(el)
          toastEl.hidden = true
          Promise.resolve(
            window.mellowStep({ action: 'Check screenshot', target: targetOf(el), value: '0.5' }),
          ).then(() => showToast('Added: Check screenshot'))
        },
      })
    }
    const urlPath = location.pathname + location.search
    const pageItems = [
      {
        label: 'Check URL',
        sub: shorten(urlPath || location.href),
        run: () => {
          window.mellowStep({ action: 'Check URL', target: location.href, value: '' })
          showToast('Added: Check URL')
        },
      },
      {
        label: 'Check page screenshot',
        sub: 'viewport',
        run: () => {
          toastEl.hidden = true
          Promise.resolve(
            window.mellowStep({ action: 'Check screenshot', target: 'page', value: '0.5' }),
          ).then(() => showToast('Added: Check page screenshot'))
        },
      },
    ]
    e.preventDefault()
    e.stopImmediatePropagation()
    mountMenu()
    menuEl.textContent = ''
    const hdr = document.createElement('div')
    hdr.className = 'hdr'
    hdr.innerHTML = '<span class="dot"></span><span>Add evaluation</span>'
    menuEl.append(hdr)
    const addButtons = (list) => {
      for (const item of list) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'item'
        btn.setAttribute('role', 'menuitem')
        const lbl = document.createElement('span')
        lbl.className = 'lbl'
        lbl.textContent = item.label
        btn.append(lbl)
        if (item.sub !== undefined) {
          const sub = document.createElement('span')
          sub.className = 'sub'
          sub.textContent = item.sub
          btn.append(sub)
        }
        btn.addEventListener('click', (ev) => {
          ev.preventDefault()
          ev.stopImmediatePropagation()
          closeMenu()
          item.run()
        })
        menuEl.append(btn)
      }
    }
    addButtons(items)
    if (items.length) {
      const sep = document.createElement('div')
      sep.className = 'sep'
      sep.setAttribute('role', 'separator')
      menuEl.append(sep)
    }
    addButtons(pageItems)
    const ftr = document.createElement('div')
    ftr.className = 'ftr'
    ftr.textContent = 'Shift + right-click for browser menu'
    menuEl.append(ftr)
    if (hasEl) {
      const r = el.getBoundingClientRect()
      Object.assign(outlineEl.style, {
        left: r.left - 3 + 'px',
        top: r.top - 3 + 'px',
        width: r.width + 6 + 'px',
        height: r.height + 6 + 'px',
      })
      outlineEl.hidden = false
    } else {
      outlineEl.hidden = true
    }
    menuEl.style.left = '0px'
    menuEl.style.top = '0px'
    menuEl.hidden = false
    menuOpen = true
    const m = menuEl.getBoundingClientRect()
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - m.width - 8))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - m.height - 8))
    menuEl.style.left = x + 'px'
    menuEl.style.top = y + 'px'
  }
  window.addEventListener('contextmenu', openEvalMenu, true)
  window.addEventListener(
    'mousedown',
    (e) => {
      if (!menuOpen) return
      if (isOwnUi(e.target)) return
      closeMenu()
      swallowClick = true
      setTimeout(() => (swallowClick = false), 0)
      e.preventDefault()
      e.stopImmediatePropagation()
    },
    true,
  )
  window.addEventListener(
    'click',
    (e) => {
      if (!swallowClick) return
      swallowClick = false
      e.preventDefault()
      e.stopImmediatePropagation()
    },
    true,
  )
  window.addEventListener(
    'keydown',
    (e) => {
      if (!menuOpen) return
      if (e.key === 'Escape') {
        closeMenu()
        e.preventDefault()
        e.stopImmediatePropagation()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const btns = [...menuEl.querySelectorAll('button[role="menuitem"]')]
        if (!btns.length) return
        const i = btns.indexOf(menuRoot.activeElement)
        const next =
          e.key === 'ArrowDown'
            ? btns[(i + 1) % btns.length]
            : btns[(i - 1 + btns.length) % btns.length]
        next.focus()
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    },
    true,
  )
  window.addEventListener(
    'scroll',
    (e) => {
      if (!isOwnUi(e.target)) closeMenu()
    },
    true,
  )
  window.addEventListener('resize', closeMenu)
})()
