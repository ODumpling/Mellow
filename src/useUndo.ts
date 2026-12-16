import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { content, emptyHistory, record, redo, undo, type Content, type History } from './editor'
import type { Listed } from './publishing'

/**
 * Editor undo and redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z or Ctrl+Y). Every edit goes through `change`,
 * which records the content it replaces. Undo restores name, steps and cases onto the current draft,
 * so the edit revision autosave tracks stays current and the restored content autosaves normally.
 */
export function useUndo(
  draft: Listed | undefined,
  edit: Dispatch<SetStateAction<Listed | undefined>>,
  enabled: boolean,
) {
  const [history, setHistory] = useState<History>(emptyHistory)
  const ref = useRef(history)
  const latest = useRef(draft)
  latest.current = draft
  const keep = (h: History) => {
    ref.current = h
    setHistory(h)
  }
  /** Apply a tester edit. Edits with the same `key` in quick succession undo together. A function
   * computes the edit from the current content, e.g. once a file chosen earlier has been read. */
  function change(
    update: Partial<Content> | ((c: Content) => Partial<Content> | undefined),
    key?: string,
  ) {
    const d = latest.current
    if (!d) return
    const next = typeof update === 'function' ? update(content(d)) : update
    if (!next) return
    keep(record(ref.current, content(d), key))
    latest.current = { ...d, ...next }
    // Functional update: keeps a revision autosave merged in since the last render.
    edit((p) => p && { ...p, ...next })
  }
  /** Note an edit applied elsewhere (e.g. a confirmed repair), replacing `before`. */
  const remember = (before: Content) => keep(record(ref.current, content(before)))
  function go(back: boolean) {
    const d = latest.current
    if (!d) return
    const r = (back ? undo : redo)(ref.current, content(d))
    if (!r) return
    keep(r.history)
    latest.current = { ...d, cases: undefined, ...r.restore }
    edit((p) => p && { ...p, cases: undefined, ...r.restore })
  }
  const clear = () => keep(emptyHistory())
  useEffect(() => {
    if (!enabled) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.defaultPrevented) return
      const k = e.key.toLowerCase()
      if (k !== 'z' && !(k === 'y' && e.ctrlKey)) return
      // Dialogs (publish summary, environment form) keep the browser's own text undo.
      if (e.target instanceof Element && e.target.closest('[role=dialog], .overlay')) return
      e.preventDefault()
      go(k === 'z' && !e.shiftKey)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled])
  return {
    change,
    remember,
    clear,
    undo: () => go(true),
    redo: () => go(false),
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
  }
}
