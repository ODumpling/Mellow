// In-page element picker for repairing a step or adding a check (server/engine.ts openPicker).
// Requires locator.js and highlight.js. Hovering outlines an element; clicking picks it without
// letting the page act on the click. A pick sends candidate targets plus the element's text and
// field value, which prefill a new check. Sensitive fields (same list as capture.js) never send
// their value. The service previews the chosen target by calling mellowPicker.highlight with its
// matches. Runs in every frame, so elements inside child frames can be picked too.
;(() => {
  if (window.mellowPicker) return
  const sensitive =
    'input[type=password],[autocomplete*=password],[autocomplete^=cc-],[autocomplete=one-time-code],[data-private],[data-sensitive]'
  const overlay = window.mellowHighlight
  const style = document.createElement('style')
  style.textContent = '.hover{border:2px dashed #7555e8;background:#7555e81a}'
  const hover = document.createElement('div')
  hover.className = 'hover'
  hover.hidden = true
  overlay.root.append(style, hover)
  if (window.top === window) overlay.message('Vesper · Click an element to pick it')
  let hovered
  const drawHover = () => {
    hover.hidden = !hovered
    if (!hovered) return
    const r = hovered.getBoundingClientRect()
    Object.assign(hover.style, {
      left: r.left - 3 + 'px',
      top: r.top - 3 + 'px',
      width: r.width + 6 + 'px',
      height: r.height + 6 + 'px',
    })
  }
  overlay.onDraw(drawHover)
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
      hovered = e.target instanceof Element ? window.mellowLocator.resolve(e.target) : undefined
      drawHover()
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
  window.mellowPicker = {
    highlight: (els) => overlay.highlight(els),
    /** Viewport rectangles of the highlighted matches, for tests. */
    highlighted: () => overlay.highlighted(),
  }
})()
