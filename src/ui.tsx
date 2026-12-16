import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronDown, LoaderCircle } from 'lucide-react'
import { active, type Summary } from './model'

export const date = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
export function Status({ run }: { run?: Summary }) {
  return (
    <span className={'status ' + run?.status}>
      {run && active(run) ? <LoaderCircle className="spin" /> : <i />}
      {run?.status || 'Not run'}
    </span>
  )
}

/** A primary action joined to a chevron that opens a menu of related actions. */
export function SplitButton({
  children,
  onClick,
  menuLabel,
  items,
}: {
  children: ReactNode
  onClick: () => void
  menuLabel: string
  items: { label: string; icon?: ReactNode; onSelect: () => void }[]
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus()
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])
  const close = () => {
    setOpen(false)
    toggle.current?.focus()
  }
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]')]
    const i = all.indexOf(document.activeElement as HTMLElement)
    const move = (n: number) => {
      e.preventDefault()
      all[(n + all.length) % all.length]?.focus()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowDown') move(i + 1)
    else if (e.key === 'ArrowUp') move(i - 1)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(all.length - 1)
    else if (e.key === 'Tab') setOpen(false)
  }
  return (
    <div className="split-button" ref={root}>
      <button className="primary" onClick={onClick}>
        {children}
      </button>
      <button
        ref={toggle}
        className="primary split-toggle"
        aria-label={menuLabel}
        title={menuLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        <ChevronDown />
      </button>
      {open && (
        <div className="split-menu" role="menu" id={menuId} onKeyDown={onMenuKey}>
          {items.map((item) => (
            <button
              key={item.label}
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                close()
                item.onSelect()
              }}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
