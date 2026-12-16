// In-page highlight overlay for element targets, used by the repair picker (picker.js), the
// editor's "Show in browser" inspector and an open recorder window (server/engine.ts showTarget).
// The service calls mellowHighlight.highlight with the elements a target matches.
// Overlays live in a closed shadow root so they never match a target. Every frame has its own
// overlay for the matches inside it; only the top page shows messages.
;(() => {
  if (window.mellowHighlight) return
  const host = document.createElement('mellow-highlight')
  const root = host.attachShadow({ mode: 'closed' })
  root.innerHTML = `<style>
:host{all:initial}div{position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;font:600 13px system-ui}
.match{border:3px solid #e8553b;background:#e8553b26;border-radius:3px}
.match b{position:absolute;top:-24px;left:-3px;background:#e8553b;color:#fff;padding:2px 7px;border-radius:4px;white-space:nowrap}
.banner{bottom:14px;left:50%;transform:translateX(-50%);background:#1d1b2e;color:#fff;padding:8px 14px;border-radius:8px;box-shadow:0 4px 18px #0005}
</style><div class="banner" hidden></div>`
  const banner = root.querySelector('.banner')
  let matches = []
  let boxes = []
  const listeners = []
  const place = (box, el) => {
    const r = el.getBoundingClientRect()
    Object.assign(box.style, {
      left: r.left - 3 + 'px',
      top: r.top - 3 + 'px',
      width: r.width + 6 + 'px',
      height: r.height + 6 + 'px',
    })
  }
  const draw = () => {
    matches.forEach((el, i) => place(boxes[i], el))
    for (const f of listeners) f()
  }
  const mount = () => {
    if (!host.isConnected) document.documentElement.append(host)
  }
  let note = ''
  /**
   * Outline `els` and return the count. The first box is labelled `<name> · 1 match`, e.g.
   * `Step 3 · 1 match`. Without matches, a named highlight says so in the banner.
   */
  function highlight(els, name) {
    mount()
    for (const b of boxes) b.remove()
    matches = [...els]
    boxes = matches.map((el, i) => {
      const box = document.createElement('div')
      box.className = 'match'
      if (!i) {
        const text = document.createElement('b')
        text.textContent =
          (name || 'Selected') +
          ' · ' +
          (matches.length === 1 ? '1 match' : matches.length + ' matches · ambiguous')
        box.append(text)
      }
      root.append(box)
      return box
    })
    if (matches[0]) matches[0].scrollIntoView({ block: 'nearest' })
    show(name && !matches.length ? name + ' · No element matches on this page' : note)
    draw()
    return matches.length
  }
  const show = (text) => {
    banner.hidden = !text
    banner.textContent = text || ''
  }
  /** Show a standing message at the bottom of the page, or hide it with no text. */
  function message(text) {
    mount()
    show((note = text || ''))
  }
  window.addEventListener('scroll', draw, true)
  window.addEventListener('resize', draw)
  if (document.documentElement) mount()
  else document.addEventListener('DOMContentLoaded', mount)
  window.mellowHighlight = {
    highlight,
    message,
    /** Shadow root for other overlays (picker.js), and a hook redrawn with the matches. */
    root,
    onDraw: (f) => listeners.push(f),
    /** Viewport rectangles of the highlighted matches, for tests. */
    highlighted: () => boxes.map((b) => b.getBoundingClientRect().toJSON()),
  }
})()
