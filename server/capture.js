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
    // Preferred target that matches only this element (server/locator.js).
    const target = window.mellowLocator.target(window.mellowLocator.resolve(el))
    window.mellowStep({ action: fill ? 'Fill' : 'Click', target, value: fill ? el.value : '' })
  }
  document.addEventListener('click', capture, true)
  document.addEventListener('change', capture, true)
})()
