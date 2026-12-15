// In-page target generator shared by the recorder (capture.js) and the repair picker (picker.js).
// Candidates come in order of preference: role and accessible name, test ID, label, text, CSS.
// Counts approximate Playwright's matching conservatively; the runner resolves targets with
// Playwright itself (server/engine.ts). When a name cannot be computed reliably, that kind is skipped.
;(() => {
  if (window.mellowLocator) return
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const interactive =
    'button,a[href],input,select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[contenteditable=true]'
  // Names from content are only trusted when no descendant changes the accessible name.
  const opaque = '[aria-hidden],[hidden],[aria-label],[aria-labelledby],img,input,select,textarea'
  const contentRoles = new Set([
    'button',
    'link',
    'heading',
    'tab',
    'menuitem',
    'option',
    'checkbox',
    'radio',
    'switch',
    'cell',
    'columnheader',
    'rowheader',
    'treeitem',
  ])
  const textInputs = ['textbox', 'searchbox', 'combobox', 'spinbutton']

  function role(el) {
    const explicit = norm(el.getAttribute('role')).split(' ')[0]
    if (explicit) return explicit
    const tag = el.localName
    if (tag === 'button') return 'button'
    if (tag === 'a' && el.hasAttribute('href')) return 'link'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (tag === 'img' && el.getAttribute('alt')) return 'img'
    if (tag !== 'input') return ''
    const type = (el.getAttribute('type') || 'text').toLowerCase()
    if (['button', 'submit', 'reset'].includes(type)) return 'button'
    if (type === 'checkbox' || type === 'radio') return type
    if (type === 'number') return 'spinbutton'
    if (type === 'range') return 'slider'
    if (type === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox'
    if (['text', 'email', 'tel', 'url'].includes(type))
      return el.hasAttribute('list') ? 'combobox' : 'textbox'
    return ''
  }

  /** Text of an element's labels, or undefined when a label wraps other controls. */
  function labelText(el) {
    const labels = [...(el.labels || [])]
    if (!labels.length) return ''
    if (labels.some((l) => [...l.querySelectorAll('input,select,textarea')].some((c) => c !== el)))
      return undefined
    return norm(labels.map((l) => l.textContent).join(' '))
  }

  /** Accessible name as Playwright computes it for common elements; undefined when unsure. */
  function name(el, r) {
    const ids = norm(el.getAttribute('aria-labelledby'))
    if (ids) {
      const parts = ids.split(' ').map((id) => document.getElementById(id))
      return parts.every(Boolean) ? norm(parts.map((p) => p.textContent).join(' ')) : undefined
    }
    const aria = norm(el.getAttribute('aria-label'))
    if (aria) return aria
    if (['input', 'select', 'textarea'].includes(el.localName)) {
      if (el.localName === 'input' && r === 'button') return norm(el.value) || undefined
      const label = labelText(el)
      if (label !== '') return label
      const title = norm(el.getAttribute('title'))
      const placeholder = textInputs.includes(r) ? norm(el.getAttribute('placeholder')) : ''
      if (title && placeholder) return undefined
      return title || placeholder || undefined
    }
    if (el.localName === 'img') return norm(el.getAttribute('alt')) || undefined
    if (contentRoles.has(r) && !el.querySelector(opaque)) {
      const text = norm(el.textContent)
      if (text) return text
    }
    return norm(el.getAttribute('title')) || undefined
  }

  const all = () => document.querySelectorAll('body *')
  const count = (test) => {
    let n = 0
    for (const e of all()) if (test(e)) n++
    return n
  }

  /** Exact text match as Playwright's getByText: the deepest element whose whole text matches. */
  function textOf(el) {
    if (el.localName === 'input')
      return ['button', 'submit', 'reset'].includes(el.type) ? norm(el.value) : ''
    if (['script', 'style', 'template', 'noscript'].includes(el.localName)) return ''
    return norm(el.textContent)
  }
  function textMatches(el, text) {
    if (textOf(el) !== text) return false
    for (const c of el.children) if (textOf(c) === text) return false
    return true
  }

  const stableId = (id) => id && !/\d{3,}|^\d|[:.]|^[a-f0-9-]{16,}$/i.test(id)
  const quote = (v) => '"' + v.replace(/["\\]/g, '\\$&') + '"'
  const unique = (selector) => {
    try {
      return document.querySelectorAll(selector).length === 1
    } catch {
      return false
    }
  }

  /** A CSS selector that matches only this element. */
  function css(el) {
    if (stableId(el.id) && unique('#' + CSS.escape(el.id))) return '#' + CSS.escape(el.id)
    const field = el.getAttribute('name')
    if (field && ['input', 'select', 'textarea'].includes(el.localName)) {
      const s = el.localName + '[name=' + quote(field) + ']'
      if (unique(s)) return s
    }
    // Shortest unique nth-child path, anchored at the nearest unique ID when it gets there first.
    const path = []
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (node !== el && stableId(node.id) && unique('#' + CSS.escape(node.id))) {
        path.unshift('#' + CSS.escape(node.id))
        break
      }
      const parent = node.parentElement
      const at = parent ? [...parent.children].indexOf(node) + 1 : 1
      path.unshift(node.localName + ':nth-child(' + at + ')')
      // A single bare nth-child is too fragile to stand alone.
      if (path.length > 1 && unique(path.join(' > '))) break
    }
    return path.join(' > ')
  }

  /**
   * Target candidates for an element in order of preference, each with the number of elements it
   * matches on the page. Options: `text: false` skips text targets (e.g. for Check text steps).
   */
  function candidates(el, options = {}) {
    const list = []
    const r = role(el)
    const n = r && name(el, r)
    if (n && n.length <= 120)
      list.push({
        by: 'role',
        role: r,
        value: n,
        count: count((e) => role(e) === r && name(e, r) === n),
      })
    const testId = el.getAttribute('data-testid')
    if (testId && testId.trim() === testId)
      list.push({
        by: 'testid',
        value: testId,
        count: count((e) => e.getAttribute('data-testid') === testId),
      })
    if (['input', 'select', 'textarea'].includes(el.localName)) {
      const label = labelText(el) || norm(el.getAttribute('aria-label'))
      if (label)
        list.push({
          by: 'label',
          value: label,
          count: count(
            (e) =>
              ['input', 'select', 'textarea'].includes(e.localName) &&
              (labelText(e) === label || norm(e.getAttribute('aria-label')) === label),
          ),
        })
    }
    const text = textOf(el)
    // Text without letters (counts, prices) usually changes between runs.
    if (options.text !== false && text && text.length <= 80 && /\p{L}/u.test(text))
      list.push({ by: 'text', value: text, count: count((e) => textMatches(e, text)) })
    list.push({ by: 'css', value: css(el), count: 1 })
    return list
  }

  /** The preferred target that matches only this element. */
  function target(el, options) {
    const best = candidates(el, options).find((c) => c.count === 1)
    const { count: _, ...t } = best
    return t
  }

  /** The element a tester means: a click inside a button or link targets the button or link. */
  const resolve = (el) => el.closest(interactive) || el

  window.mellowLocator = { candidates, target, resolve }
})()
