// In-page element picker for repairing a step or adding a check (server/engine.ts openPicker).
// Requires locator.js. Hovering outlines an element; clicking picks it without letting the page
// act on the click. A pick sends candidate targets plus the element's text and field value, which
// prefill a new check. Sensitive fields (same list as capture.js) never send their value.
// The service previews the chosen target by calling mellowPicker.highlight with its matches.
// Overlays live in a closed shadow root so they never match a target.
;(() => {
  if (window.mellowPicker || window.top !== window) return
  const sensitive =
    'input[type=password],[autocomplete*=password],[autocomplete^=cc-],[autocomplete=one-time-code],[data-private],[data-sensitive]'
  const host = document.createElement('mellow-picker')
  const root = host.attachShadow({ mode: 'closed' })
  root.innerHTML = `<style>
:host{all:initial}div{position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;font:600 13px system-ui}
.hover{border:2px dashed #7555e8;background:#7555e81a}
.match{border:3px solid #e8553b;background:#e8553b26;border-radius:3px}
.match b{position:absolute;top:-24px;left:-3px;background:#e8553b;color:#fff;padding:2px 7px;border-radius:4px;white-space:nowrap}
.banner{bottom:14px;left:50%;transform:translateX(-50%);background:#1d1b2e;color:#fff;padding:8px 14px;border-radius:8px;box-shadow:0 4px 18px #0005}
</style><div class="banner">Mellow · Click an element to pick it</div><div class="hover" hidden></div>`
  const hover = root.querySelector('.hover')
  let matches = []
  let boxes = []
  const place = (box, el) => {
    const r = el.getBoundingClientRect()
    Object.assign(box.style, {
      left: r.left - 3 + 'px',
      top: r.top - 3 + 'px',
      width: r.width + 6 + 'px',
      height: r.height + 6 + 'px',
    })
  }
  let hovered
  const draw = () => {
    hover.hidden = !hovered
    if (hovered) place(hover, hovered)
    matches.forEach((el, i) => place(boxes[i], el))
  }
  function highlight(els) {
    for (const b of boxes) b.remove()
    matches = [...els]
    boxes = matches.map((el, i) => {
      const box = document.createElement('div')
      box.className = 'match'
      if (!i) {
        const label = document.createElement('b')
        label.textContent =
          matches.length === 1 ? 'Selected · 1 match' : matches.length + ' matches · ambiguous'
        box.append(label)
      }
      root.append(box)
      return box
    })
    if (matches[0]) matches[0].scrollIntoView({ block: 'nearest' })
    draw()
    return matches.length
  }
  const mount = () => {
    if (!host.isConnected) document.documentElement.append(host)
  }
  const stop = (e) => {
    if (!e.isTrusted) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'submit'])
    window.addEventListener(type, stop, true)
  window.addEventListener(
    'mousemove',
    (e) => {
      mount()
      hovered = e.target instanceof Element ? window.mellowLocator.resolve(e.target) : undefined
      draw()
    },
    true,
  )
  window.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted) return
      stop(e)
      if (!(e.target instanceof Element)) return
      const el = window.mellowLocator.resolve(e.target)
      const field =
        e.target.closest('input, textarea, select') ||
        (el.matches('input, textarea, select') ? el : null)
      const value =
        !field || field.closest(sensitive)
          ? undefined
          : field instanceof HTMLSelectElement
            ? [...field.selectedOptions].map((o) => o.label).join('\n')
            : field.value
      const text = (el instanceof HTMLElement ? el.innerText : el.textContent || '').trim()
      window.mellowPicked(window.mellowLocator.candidates(el), { text, value })
    },
    true,
  )
  window.addEventListener('scroll', draw, true)
  window.addEventListener('resize', draw)
  if (document.documentElement) mount()
  else document.addEventListener('DOMContentLoaded', mount)
  window.mellowPicker = {
    highlight,
    /** Viewport rectangles of the highlighted matches, for tests. */
    highlighted: () => boxes.map((b) => b.getBoundingClientRect().toJSON()),
  }
})()
