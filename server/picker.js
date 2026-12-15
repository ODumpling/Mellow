// In-page element picker for repairing a step (server/engine.ts openPicker). Requires locator.js
// and highlight.js. Hovering outlines an element; clicking picks it without letting the page act
// on the click. The service previews the chosen target by calling mellowPicker.highlight with its
// matches.
;(() => {
  if (window.mellowPicker || window.top !== window) return
  const overlay = window.mellowHighlight
  const style = document.createElement('style')
  style.textContent = '.hover{border:2px dashed #7555e8;background:#7555e81a}'
  const hover = document.createElement('div')
  hover.className = 'hover'
  hover.hidden = true
  overlay.root.append(style, hover)
  overlay.message('Mellow · Click the element this step should use')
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
      window.mellowPicked(window.mellowLocator.candidates(el))
    },
    true,
  )
  window.mellowPicker = {
    highlight: (els) => overlay.highlight(els),
    /** Viewport rectangles of the highlighted matches, for tests. */
    highlighted: () => overlay.highlighted(),
  }
})()
