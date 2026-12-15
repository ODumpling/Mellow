;(() => {
  // Values typed into these fields never leave the page: they are recorded as `{{name}}` variable
  // references, resolved from the environment at run time. Mark other fields with data-sensitive.
  const sensitive =
    'input[type=password],[autocomplete*=password],[autocomplete^=cc-],[autocomplete=one-time-code],[data-private],[data-sensitive]'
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
  const capture = (e) => {
    const el = e.target
    if (!(el instanceof HTMLElement) || !e.isTrusted) return
    if (el.closest('input[type=hidden]')) return
    const entry = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    const fill = entry && !['button', 'submit', 'checkbox', 'radio'].includes(el.type)
    const choice = el.closest('select')
    // Fields and selects record their value on change; everything else records a click.
    if (e.type === 'click' ? fill || choice : !fill && !choice) return
    const secret = !!el.closest(sensitive)
    if (secret && !fill && !choice) return
    // Preferred target that matches only this element (server/locator.js).
    const target = window.mellowLocator.target(window.mellowLocator.resolve(choice || el))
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
})()
