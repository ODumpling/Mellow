;(() => {
  const capture = (e) => {
    const el = e.target
    if (!(el instanceof HTMLElement) || !e.isTrusted) return
    if (
      el.closest(
        'input[type=password],input[type=hidden],[autocomplete*=password],[autocomplete^=cc-],[data-private]',
      )
    )
      return
    const entry = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    const fill = entry && !['button', 'submit', 'checkbox', 'radio'].includes(el.type)
    if ((e.type === 'click' && fill) || (e.type === 'change' && !fill)) return
    const path = []
    const label = el.getAttribute('aria-label')
    const text = el.textContent?.trim()
    const human = label || (el.matches('button,a') && text && text.length < 80 ? text : null)
    let node = el
    while (node) {
      if (node.id) {
        path.unshift('#' + CSS.escape(node.id))
        break
      }
      const parent = node.parentElement
      path.unshift(
        node.localName +
          ':nth-child(' +
          (parent ? Array.from(parent.children).indexOf(node) + 1 : 1) +
          ')',
      )
      node = parent
    }
    const target = el.id ? '#' + CSS.escape(el.id) : human || 'css=' + path.join(' > ')
    window.mellowStep({ action: fill ? 'Fill' : 'Click', target, value: fill ? el.value : '' })
  }
  document.addEventListener('click', capture, true)
  document.addEventListener('change', capture, true)
})()
