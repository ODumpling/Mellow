import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ClipboardPaste,
  Columns3,
  GitFork,
  MoreHorizontal,
  Plus,
  Settings2,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import type { CaseRow, CaseTable, Cell, Column } from './caseTypes'
import { addOutcome } from './caseFlowModel'
import { describeStepTarget, type Step } from './definition'
import { describeStep } from './editor'
import { cellValue, generateCases, validateColumn } from './caseValues'
import {
  appendCases,
  assignCases,
  cellLabel,
  normalized,
  pasteRows,
  removeCase,
} from './caseGridData'
import './caseGrid.css'

type Props = {
  table: CaseTable
  onChange: (table: CaseTable, steps?: Step[]) => void
  steps?: Step[]
  selected: string[]
  onSelect: (ids: string[]) => void
  active: string
  onActive: (id: string) => void
  variables: string[]
  timeZone: string
  initialIds?: string[]
}
type Context = Pick<Props, 'variables' | 'timeZone'> & { at: number }

const types: Record<Column['type'], string> = {
  text: 'Text',
  integer: 'Integer',
  decimal: 'Decimal',
  date: 'Date',
  datetime: 'Date and time',
  boolean: 'Boolean',
  enum: 'List / Enum',
  reference: 'Environment reference',
}
const hints: Partial<Record<Column['type'], string>> = {
  date: 'YYYY-MM-DD or Today + 1 day',
  datetime: 'YYYY-MM-DD HH:mm',
  decimal: '0.00',
  integer: '0',
  reference: 'Variable name',
}
const modes = { raw: 'Invalid input', empty: 'Empty · clear', null: 'Null · skip' }
const pills = { raw: 'Invalid', empty: 'Empty · clear', null: 'Null · skip' }
const unbindable: string[] = ['Upload file']
const blank = { value: '' }

function Dialog({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} className="cg-dialog" role="dialog" aria-labelledby={id} onCancel={close}>
      <div className="cg-bar">
        <h2 id={id}>{title}</h2>
        <button className="cg-icon" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

function CellEditor({
  column,
  cell,
  name,
  change,
  context,
}: {
  column: Column
  cell: Cell
  name: string
  change: (next: Cell) => void
  context: Context
}) {
  const uid = useId()
  const [picking, setPicking] = useState(false)
  const { type } = column
  const { mode, value } = cell
  const { variables, timeZone, at } = context
  let error = '',
    note = ''
  try {
    const preview = cellValue(column, cell, at, timeZone)
    if (mode === 'raw') note = 'Deliberate invalid input'
    else if (
      !mode &&
      type === 'reference' &&
      value &&
      !variables.includes(preview?.slice(2, -2) ?? value)
    )
      note = 'Missing in this environment'
    else if (
      !mode &&
      (type === 'date' || type === 'datetime' || type === 'decimal') &&
      preview &&
      preview !== value
    )
      note = preview
  } catch (e) {
    error = (e as Error).message
  }
  const choices =
    type === 'boolean'
      ? [
          { id: 'true', label: 'True' },
          { id: 'false', label: 'False' },
        ]
      : type === 'enum'
        ? (column.options ?? [])
        : undefined
  const attrs = {
    'aria-label': name,
    'aria-invalid': !!error,
    'aria-describedby': error || note ? uid : undefined,
    value,
    onChange: (e: { target: { value: string } }) => change({ ...cell, value: e.target.value }),
  }
  return (
    <div className="cg-cell">
      <div className="cg-inline">
        {mode !== 'empty' &&
          mode !== 'null' &&
          (choices && !mode ? (
            <select {...attrs}>
              <option value="">Choose…</option>
              {value && !choices.some((o) => o.id === value) && (
                <option value={value}>Unknown value</option>
              )}
              {choices.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              maxLength={4000}
              {...attrs}
              autoComplete="off"
              spellCheck={false}
              placeholder={mode ? 'Raw text' : hints[type]}
              list={type === 'reference' || type === 'date' ? uid + '-list' : undefined}
            />
          ))}
        {type === 'reference' || type === 'date' ? (
          <datalist id={uid + '-list'}>
            {(type === 'reference'
              ? variables
              : ['Yesterday', 'Today', 'Tomorrow', 'Today + 30 days']
            ).map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        ) : null}
        {mode || picking ? (
          <select
            aria-label={name + ' input mode'}
            title={mode ? modes[mode] : 'Value · change input mode'}
            className={mode ? 'cg-mode chosen' : 'cg-mode'}
            value={mode ?? ''}
            autoFocus={picking}
            onBlur={() => setPicking(false)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setPicking(false)
              }
            }}
            onChange={(e) => {
              const next = e.target.value as Cell['mode']
              const text =
                next === 'empty' || next === 'null'
                  ? ''
                  : next === 'raw' && !mode
                    ? cellLabel(column, cell)
                    : value
              setPicking(false)
              change(next ? { value: text, mode: next } : { value: text })
            }}
          >
            <option value="">Value</option>
            {Object.entries(mode ? pills : modes).map(([k, label]) =>
              k === 'raw' && type === 'reference' ? null : (
                <option value={k} key={k}>
                  {label}
                </option>
              ),
            )}
          </select>
        ) : (
          <button
            type="button"
            className="cg-icon cg-mode-toggle"
            aria-label={name + ' input mode'}
            title="Change input mode (Invalid input, Clear field, or Skip step)"
            onClick={() => setPicking(true)}
          >
            <MoreHorizontal />
          </button>
        )}
      </div>
      {(error || note) && (
        <small
          id={uid}
          className={error ? 'cg-error' : mode === 'raw' || type === 'reference' ? 'cg-warn' : ''}
        >
          {error || note}
        </small>
      )}
    </div>
  )
}

function ColumnFields({ column: c, change }: { column: Column; change: (next: Column) => void }) {
  const edit = (patch: Partial<Column>) => change({ ...c, ...patch })
  const number = c.type === 'integer' || c.type === 'decimal'
  const options = c.options ?? []
  return (
    <>
      <div className="cg-fields">
        <label>
          Column name
          <input
            maxLength={150}
            autoFocus
            value={c.name}
            onChange={(e) => edit({ name: e.target.value })}
          />
        </label>
        <label>
          Type
          <select
            aria-label="Type"
            value={c.type}
            onChange={(e) =>
              change({ id: c.id, name: c.name, type: e.target.value as Column['type'] })
            }
          >
            {Object.entries(types).map(([key, label]) => (
              <option value={key} key={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(number || c.type === 'date' || c.type === 'datetime' || c.type === 'text') && (
        <div className="cg-fields">
          {(['min', 'max'] as const).map((key) => {
            const exclusive = key === 'min' ? 'exclusiveMin' : 'exclusiveMax'
            return (
              <div key={key}>
                <label>
                  {key === 'min' ? 'Minimum' : 'Maximum'}
                  {c.type === 'text' ? ' length' : ''}
                  <input
                    maxLength={4000}
                    value={c[key] ?? ''}
                    placeholder={
                      c.type === 'date' || c.type === 'datetime' ? hints[c.type] : 'No limit'
                    }
                    onChange={(e) => edit({ [key]: e.target.value || undefined })}
                  />
                </label>
                {c.type !== 'text' && (
                  <label className="cg-check">
                    <input
                      type="checkbox"
                      checked={!!c[exclusive]}
                      onChange={(e) => edit({ [exclusive]: e.target.checked })}
                    />
                    Exclusive {key}
                  </label>
                )}
              </div>
            )
          })}
          {number && (
            <label>
              Step
              <input
                maxLength={4000}
                value={c.step ?? ''}
                onChange={(e) => edit({ step: e.target.value || undefined })}
              />
            </label>
          )}
          {c.type === 'decimal' && (
            <label>
              Precision (decimal places)
              <input
                type="number"
                min="0"
                value={c.precision ?? ''}
                onChange={(e) =>
                  edit({ precision: e.target.value === '' ? undefined : e.target.valueAsNumber })
                }
              />
            </label>
          )}
          {c.type === 'text' && (
            <label>
              Format (regular expression)
              <input
                maxLength={4000}
                spellCheck={false}
                value={c.pattern ?? ''}
                onChange={(e) => edit({ pattern: e.target.value || undefined })}
              />
            </label>
          )}
        </div>
      )}
      {c.type === 'enum' && (
        <fieldset className="cg-stack">
          <legend>Options</legend>
          {options.map((o, i) => (
            <div key={o.id} className="cg-inline">
              <input
                maxLength={150}
                aria-label={'Option ' + (i + 1)}
                value={o.label}
                onChange={(e) =>
                  edit({
                    options: options.map((item) =>
                      item === o ? { ...o, label: e.target.value } : item,
                    ),
                  })
                }
              />
              <button
                className="cg-icon"
                aria-label={'Remove option ' + (i + 1)}
                onClick={() => edit({ options: options.filter((item) => item !== o) })}
              >
                <X />
              </button>
            </div>
          ))}
          <button
            disabled={options.length >= 500}
            onClick={() => edit({ options: [...options, { id: crypto.randomUUID(), label: '' }] })}
          >
            <Plus />
            Add option
          </button>
        </fieldset>
      )}
    </>
  )
}

function ColumnDialog({
  initial,
  generate,
  table,
  save,
  remove,
  close,
  context,
}: {
  initial: Column
  generate: boolean
  table: CaseTable
  save: (column: Column, rows: CaseRow[]) => void
  remove: () => void
  close: () => void
  context: Context
}) {
  const { columns, rows } = table.dataset
  const [column, setColumn] = useState(initial)
  const [preview, setPreview] = useState(generate)
  const [defaults, setDefaults] = useState<CaseRow['cells']>({})
  const [template, setTemplate] = useState('')
  const [overrides, setOverrides] = useState<Record<number, boolean>>({})
  const existing = columns.find((c) => c.id === column.id)
  const bound = Object.values(table.bindings).some((b) => b.columnId === column.id)
  const others = columns.filter((c) => c.id !== column.id)
  const result = useMemo(() => {
    try {
      if (
        column.precision !== undefined &&
        (column.precision < 0 || column.precision > 100 || !Number.isInteger(column.precision))
      )
        throw Error('Use 0?100 decimal places.')
      if (!column.name.trim()) throw Error('Enter a column name.')
      if (others.some((c) => normalized(c.name) === normalized(column.name)))
        throw Error('Use a unique column name.')
      validateColumn(column)
      if (!preview) return { items: [] }
      const used = new Set(
        rows
          .map((r) => r.cells[column.id])
          .filter(Boolean)
          .map((c) => JSON.stringify([c.mode ?? '', c.value])),
      )
      const items = generateCases(column).map(({ cell, reason }) => ({
        cell,
        reason,
        duplicate: used.has(JSON.stringify([cell.mode ?? '', cell.value])),
      }))
      return { items }
    } catch (e) {
      return { items: [], error: (e as Error).message }
    }
  }, [column, columns, rows, preview])
  const chosen = result.items.filter((item, i) => overrides[i] ?? !item.duplicate)
  const limitError =
    preview && chosen.length + rows.length > 1000
      ? 'This list can have up to 1,000 cases.'
      : preview && chosen.some((item) => item.cell.value.length > 4000)
        ? 'Each value can contain up to 4,000 characters. Deselect longer values.'
        : ''
  const canGenerate = column.type !== 'reference'
  return (
    <Dialog
      title={preview ? 'Generate cases' : existing ? 'Edit column' : 'Add column'}
      close={close}
    >
      <ColumnFields
        column={column}
        change={(c) => {
          setColumn(c)
          setOverrides({})
          if (c.type === 'reference') setPreview(false)
        }}
      />
      {column.type === 'datetime' && (
        <small>
          Times use {context.timeZone}. Include a UTC offset for repeated local times, such as
          01:30+01:00.
        </small>
      )}
      {column.type === 'date' && (
        <small>
          Use YYYY-MM-DD or a relative date such as Today + 30 days. Preview uses {context.timeZone}
          .
        </small>
      )}
      {column.type === 'reference' && (
        <small>Enter variable names only. Vesper resolves them in the run environment.</small>
      )}
      {existing && existing.type !== column.type && (
        <small className="cg-warn">
          Review existing values and bindings after changing the type.
        </small>
      )}
      {result.error && (
        <small role="alert" className="cg-error">
          {result.error}
        </small>
      )}
      {canGenerate && (
        <label className="cg-check">
          <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
          Generate cases
        </label>
      )}
      {preview && !result.error && (
        <>
          {others.length > 0 && (
            <fieldset className="cg-stack">
              <legend>Other inputs</legend>
              <label>
                Start with
                <select
                  value={template}
                  onChange={(e) => {
                    setTemplate(e.target.value)
                    setDefaults(rows.find((r) => r.id === e.target.value)?.cells ?? {})
                  }}
                >
                  <option value="">Blank values</option>
                  {rows.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="cg-fields">
                {others.map((c) => (
                  <div key={c.id}>
                    {c.name}
                    <CellEditor
                      column={c}
                      context={context}
                      name={'Default ' + c.name}
                      cell={defaults[c.id] ?? blank}
                      change={(v) => setDefaults({ ...defaults, [c.id]: v })}
                    />
                  </div>
                ))}
              </div>
            </fieldset>
          )}
          <div className="cg-bar">
            <strong>
              Suggestions · {chosen.length} of {result.items.length}
            </strong>
            <button
              onClick={() =>
                setOverrides(
                  Object.fromEntries(
                    result.items.map((_, i) => [i, chosen.length !== result.items.length]),
                  ),
                )
              }
            >
              {chosen.length === result.items.length ? 'Clear all' : 'Select all'}
            </button>
          </div>
          <div className="cg-suggestions">
            {result.items.map(({ cell, reason, duplicate }, i) => (
              <label className="cg-check" key={i}>
                <input
                  type="checkbox"
                  checked={overrides[i] ?? !duplicate}
                  onChange={(e) => setOverrides({ ...overrides, [i]: e.target.checked })}
                />
                <strong>{cellLabel(column, cell).slice(0, 80) || 'Blank'}</strong>
                <span>{reason}</span>
                {duplicate && <small className="cg-warn">Existing value</small>}
              </label>
            ))}
          </div>
          <small>
            New cases keep the other inputs above. Assign their expected outcomes before running.
          </small>
        </>
      )}
      {limitError && (
        <small role="alert" className="cg-error">
          {limitError}
        </small>
      )}
      <div className="cg-bar cg-actions">
        {existing && (
          <button
            className="cg-delete"
            disabled={bound}
            title={bound ? 'Remove step bindings first' : undefined}
            onClick={remove}
          >
            <Trash2 />
            Delete column
          </button>
        )}
        {bound && <small>Used by a step</small>}
        <button className="cg-end" onClick={close}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={!!limitError || !!result.error || (preview && !chosen.length)}
          onClick={() =>
            save(
              { ...column, name: column.name.trim() },
              chosen.map(({ cell, reason }) => ({
                id: crypto.randomUUID(),
                label:
                  column.name.trim().slice(0, 80) +
                  ' · ' +
                  (cellLabel(column, cell).slice(0, 50) || reason),
                cells: { ...defaults, [column.id]: cell },
              })),
            )
          }
        >
          {preview ? 'Add ' + chosen.length + ' cases' : 'Save column'}
        </button>
      </div>
    </Dialog>
  )
}
function PasteDialog({
  table,
  add,
  close,
}: {
  table: CaseTable
  add: (rows: CaseRow[]) => void
  close: () => void
}) {
  const { columns, rows } = table.dataset
  const [text, setText] = useState('')
  const [firstIsLabel, setLabeled] = useState<boolean>()
  const labeled =
    firstIsLabel ??
    (columns.length === 0 || text.split('\n', 1)[0].split('\t').length > columns.length)
  const parsed = useMemo(() => {
    try {
      const added = pasteRows(text, columns, labeled)
      if (added.length + rows.length > 1000) throw Error('This list can have up to 1,000 cases.')
      return { added }
    } catch (e) {
      return { added: [], error: (e as Error).message }
    }
  }, [text, columns, labeled, rows.length])
  return (
    <Dialog title="Paste cases" close={close}>
      <small>
        Paste one case per line, without headers. Separate inputs with tabs. Use option labels and
        variable names only. Blank fields clear the input.
      </small>
      {!!columns.length && (
        <label className="cg-check">
          <input type="checkbox" checked={labeled} onChange={(e) => setLabeled(e.target.checked)} />
          First field is the case label
        </label>
      )}
      <label>
        {[...(labeled ? ['Case label'] : []), ...columns.map((c) => c.name)].join('  ·  ')}
        <textarea
          rows={8}
          autoFocus
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {parsed.error ? (
        <small className="cg-error" role="alert">
          {parsed.error}
        </small>
      ) : (
        <small>
          {!labeled && 'The first input also names each case. '}Repeated labels get a number.
          Existing rows stay unchanged.
        </small>
      )}
      <div className="cg-bar cg-actions">
        <button className="cg-end" onClick={close}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={!parsed.added.length}
          onClick={() => add(parsed.added)}
        >
          Add {parsed.added.length} cases
        </button>
      </div>
    </Dialog>
  )
}

function OutcomeMenu({
  table,
  steps,
  onChange,
}: {
  table: CaseTable
  steps: Step[]
  onChange: Props['onChange']
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      ref.current?.querySelector<HTMLButtonElement>('.cg-menu-toggle')?.focus()
    }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  const split = new Set(table.splits.flatMap((s) => s.paths.flatMap((p) => p.stepIds)))
  const checks = steps.filter((s) => s.action === 'Check visible' && !split.has(s.id))
  function pick(visible?: Step) {
    setOpen(false)
    const result = addOutcome(table, steps, visible)
    if (visible) onChange(result.table, result.steps)
    else onChange(result.table)
  }
  return (
    <div className="cg-menu-wrap" ref={ref}>
      <button
        className="cg-menu-toggle"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <GitFork />
        Expect outcome
      </button>
      {open && (
        <div className="cg-menu" role="menu" aria-label="Expect outcome">
          {checks.map((s) => (
            <button
              key={s.id}
              role="menuitem"
              title={'Step ' + (steps.indexOf(s) + 1) + ' · ' + describeStep(s)}
              onClick={() => pick(s)}
            >
              Visible / Absent · {describeStepTarget(s)}
            </button>
          ))}
          <button role="menuitem" onClick={() => pick()}>
            Custom split (Accepted / Rejected)
          </button>
        </div>
      )}
    </div>
  )
}

export function CaseGrid({
  table,
  onChange,
  steps = [],
  selected,
  onSelect,
  active,
  onActive,
  variables,
  timeZone,
  initialIds,
}: Props) {
  const { dataset, splits, assignments, included, bindings } = table
  const { columns, rows } = dataset
  const [editing, setEditing] = useState<{ column: Column; generate: boolean }>()
  const [paste, setPaste] = useState(false)
  const [filter, setFilter] = useState(() => initialIds && new Set(initialIds))
  const newLabel = useRef<string | undefined>(undefined)
  const [splitId, setSplitId] = useState('')
  const [pathId, setPathId] = useState('')
  const [undo, setUndo] = useState<{
    before: CaseTable['assignments']
    after: CaseTable['assignments']
    count: number
  }>()
  const at = Date.now()
  const context = { variables, timeZone, at }
  const split = splits.find((s) => s.id === splitId) ?? splits[0]
  const path = split?.paths.find((p) => p.id === pathId)
  const all = rows.map((r) => r.id)
  const scope = new Set(included ?? all)
  const picked = new Set(selected.filter((id) => scope.has(id)))
  const visible = filter ? rows.filter((r) => filter.has(r.id)) : rows
  const eligible = visible.filter((r) => scope.has(r.id)).map((r) => r.id)
  const selectedHere = eligible.filter((id) => picked.has(id))
  const changes = (ids: string[]) =>
    path ? ids.filter((id) => assignments[id]?.[split.id] !== path.id) : []
  const allChanges = changes(visible.map((r) => r.id))
  const selectedChanges = changes(selectedHere)
  const empty = !rows.length && !filter
  const bindable = steps.filter((s) => !unbindable.includes(s.action) && !bindings[s.id])
  const stepName = (s: Step) => 'Step ' + (steps.indexOf(s) + 1)
  function bind(stepId: string, columnId?: string) {
    const next = { ...bindings }
    if (columnId) next[stepId] = { columnId }
    else delete next[stepId]
    onChange({ ...table, bindings: next })
  }
  const newCase = () =>
    add([{ id: crypto.randomUUID(), label: 'Case ' + (rows.length + 1), cells: {} }])
  const labels = new Map<string, number>()
  rows.forEach((row) => {
    const key = normalized(row.label)
    labels.set(key, (labels.get(key) ?? 0) + 1)
  })
  function bulk(targets: string[]) {
    if (!path) return
    const next = assignCases(table, targets, split.id, path.id)
    setUndo({ before: assignments, after: next.assignments, count: targets.length })
    onChange(next)
  }
  function setScope(ids?: string[]) {
    onChange({ ...table, included: ids })
    if (ids) onSelect(selected.filter((id) => ids.includes(id)))
  }
  function update(row: CaseRow) {
    onChange({
      ...table,
      dataset: { ...dataset, rows: rows.map((r) => (r.id === row.id ? row : r)) },
    })
  }
  function add(additions: CaseRow[], nextColumns = columns) {
    onChange({
      ...table,
      dataset: { ...dataset, columns: nextColumns, rows: appendCases(rows, additions) },
    })
    if (additions.length) {
      newLabel.current = additions[0].id
      setFilter(undefined)
      onActive(additions[0].id)
    }
    setPaste(false)
    setEditing(undefined)
  }
  function drop(row: CaseRow) {
    if (!confirm('Delete “' + row.label + '” and its outcomes?')) return
    const next = removeCase(table, row.id)
    onChange(next)
    onSelect(selected.filter((id) => id !== row.id))
    if (active === row.id) onActive(next.dataset.rows[0]?.id ?? '')
  }
  function dropColumn(c: Column) {
    if (!confirm('Delete “' + c.name + '” and its values in all cases?')) return
    onChange({
      ...table,
      dataset: {
        ...dataset,
        columns: columns.filter((col) => col.id !== c.id),
        rows: rows.map((row) => {
          const cells = { ...row.cells }
          delete cells[c.id]
          return { ...row, cells }
        }),
      },
    })
    setEditing(undefined)
  }
  return (
    <section className="cg" aria-label="Cases">
      <div className="cg-bar">
        {!empty && (
          <>
            <button disabled={rows.length >= 1000} onClick={newCase}>
              <Plus />
              Add case
            </button>
            <button disabled={rows.length >= 1000} onClick={() => setPaste(true)}>
              <ClipboardPaste />
              Paste cases
            </button>
          </>
        )}
        <div className="cg-bar cg-end">
          <button
            disabled={columns.length >= 100}
            onClick={() =>
              setEditing({
                column: { id: crypto.randomUUID(), name: '', type: 'text' },
                generate: false,
              })
            }
          >
            <Columns3 />
            Add column
          </button>
          <OutcomeMenu table={table} steps={steps} onChange={onChange} />
        </div>
      </div>
      {filter && (
        <div className="cg-bar cg-filter">
          Showing {visible.length} of {rows.length} cases · Run all includes every included case
          <button onClick={() => setFilter(undefined)}>
            <X />
            Clear filter
          </button>
        </div>
      )}
      {split && (
        <div className="cg-bar cg-bulk">
          <strong>Expected outcome</strong>
          <select
            aria-label="Outcome split"
            value={split.id}
            onChange={(e) => {
              setSplitId(e.target.value)
              setPathId('')
            }}
          >
            {splits.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Bulk path"
            value={path?.id ?? ''}
            onChange={(e) => setPathId(e.target.value)}
          >
            <option value="">Choose path…</option>
            {split.paths.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button disabled={!allChanges.length} onClick={() => bulk(allChanges)}>
            {filter ? 'Set shown' : 'Set all'} ({allChanges.length})
          </button>
          <button disabled={!selectedChanges.length} onClick={() => bulk(selectedChanges)}>
            Set selected ({selectedChanges.length})
          </button>
          {undo?.after === assignments && (
            <button
              onClick={() => {
                onChange({ ...table, assignments: undo.before })
                setUndo(undefined)
              }}
            >
              <Undo2 />
              Undo {undo.count} {undo.count === 1 ? 'change' : 'changes'}
            </button>
          )}
        </div>
      )}
      {empty ? (
        <div className="cg-start">
          <strong>Add the cases this test should run</strong>
          <small>
            Each case is one row of inputs. The steps run once per case, using that row’s values.
          </small>
          <div className="cg-bar">
            <button className="primary" onClick={newCase}>
              <Plus />
              Add first case
            </button>
            <button onClick={() => setPaste(true)}>
              <ClipboardPaste />
              Paste cases
            </button>
            {columns.length > 0 && columns[0].type !== 'reference' && (
              <button onClick={() => setEditing({ column: columns[0], generate: true })}>
                <Sparkles />
                Generate cases
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          className="cg-scroll"
          role="region"
          tabIndex={0}
          aria-label="Case inputs and expected outcomes"
        >
          <table aria-label={dataset.name + ' cases'}>
            <thead>
              <tr>
                <th scope="col" title="Included cases are saved as this test’s coverage">
                  Include
                </th>
                <th scope="col" title="Selected cases run once or take a bulk change">
                  <label className="cg-check">
                    <input
                      aria-label="Select shown included cases for one run"
                      type="checkbox"
                      checked={!!eligible.length && eligible.length === selectedHere.length}
                      ref={(node) => {
                        if (node)
                          node.indeterminate =
                            selectedHere.length > 0 && selectedHere.length < eligible.length
                      }}
                      disabled={!eligible.length}
                      onChange={(e) =>
                        onSelect(
                          e.target.checked
                            ? [...new Set([...picked, ...eligible])]
                            : [...picked].filter((id) => !eligible.includes(id)),
                        )
                      }
                    />
                    Select
                  </label>
                </th>
                <th scope="col">Case label</th>
                {columns.map((c) => (
                  <th key={c.id} scope="col">
                    <div className="cg-bar">
                      <button
                        className="cg-heading"
                        aria-label={'Edit column ' + c.name}
                        onClick={() => setEditing({ column: c, generate: false })}
                      >
                        {c.name}
                        <Settings2 />
                      </button>
                      {c.type !== 'reference' && (
                        <button
                          className="cg-icon"
                          title={'Generate cases for ' + c.name}
                          aria-label={'Generate cases for ' + c.name}
                          onClick={() => setEditing({ column: c, generate: true })}
                        >
                          <Sparkles />
                        </button>
                      )}
                      <small className="cg-type">
                        {types[c.type]}
                        {c.type === 'date' && ' · ' + timeZone}
                      </small>
                    </div>
                    {(() => {
                      const bound = steps.filter((s) => bindings[s.id]?.columnId === c.id)
                      if (!bound.length && !bindable.length) return null
                      const picker = bindable.length > 0 && (
                        <select
                          className={bound.length ? 'cg-connect-more' : 'cg-connect'}
                          aria-label={'Connect ' + c.name + ' to step'}
                          value=""
                          onChange={(e) => e.target.value && bind(e.target.value, c.id)}
                        >
                          <option value="">{bound.length ? '+ Step…' : 'Connect to step…'}</option>
                          {bindable.map((s) => (
                            <option key={s.id} value={s.id}>
                              {stepName(s)} · {describeStep(s).slice(0, 60)}
                            </option>
                          ))}
                        </select>
                      )
                      if (!bound.length) return picker
                      return (
                        <div className="cg-binds">
                          {bound.map((s) => (
                            <span key={s.id} className="cg-bind" title={describeStep(s)}>
                              → {stepName(s)}
                              <button
                                type="button"
                                aria-label={'Disconnect ' + c.name + ' from ' + stepName(s)}
                                title={'Disconnect from ' + stepName(s)}
                                onClick={() => bind(s.id)}
                              >
                                <X />
                              </button>
                            </span>
                          ))}
                          {picker}
                        </div>
                      )
                    })()}
                  </th>
                ))}
                {splits.map((s) => (
                  <th key={s.id} scope="col">
                    {s.name}
                    <small>Expected path</small>
                  </th>
                ))}
                <th scope="col" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {visible.map((row, i) => {
                const { id, label } = row
                const name = label || 'Row ' + (i + 1)
                const invalid = !label.trim() || labels.get(normalized(label))! > 1
                return (
                  <tr
                    key={id}
                    aria-current={id === active ? 'true' : undefined}
                    onFocus={() => {
                      if (active !== id) onActive(id)
                    }}
                    onClick={() => {
                      if (active !== id) onActive(id)
                    }}
                  >
                    <td>
                      <input
                        type="checkbox"
                        aria-label={'Include ' + name}
                        checked={scope.has(id)}
                        onChange={(e) =>
                          setScope(
                            e.target.checked ? [...scope, id] : [...scope].filter((k) => k !== id),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={'Select ' + name + ' for one run'}
                        disabled={!scope.has(id)}
                        checked={picked.has(id)}
                        onChange={(e) =>
                          onSelect(
                            e.target.checked
                              ? [...picked, id]
                              : [...picked].filter((k) => k !== id),
                          )
                        }
                      />
                    </td>
                    <th scope="row">
                      <input
                        ref={(node) => {
                          if (node && newLabel.current === id) {
                            newLabel.current = undefined
                            node.focus()
                            node.select()
                          }
                        }}
                        maxLength={150}
                        aria-label={'Case label ' + (i + 1)}
                        value={label}
                        aria-invalid={invalid}
                        onChange={(e) => update({ ...row, label: e.target.value })}
                      />
                      {invalid && (
                        <small className="cg-error">
                          {label.trim() ? 'Duplicate label' : 'Enter a label'}
                        </small>
                      )}
                    </th>
                    {columns.map((c) => (
                      <td key={c.id}>
                        <CellEditor
                          column={c}
                          name={name + ' · ' + c.name}
                          context={context}
                          cell={row.cells[c.id] ?? blank}
                          change={(cell) =>
                            update({ ...row, cells: { ...row.cells, [c.id]: cell } })
                          }
                        />
                      </td>
                    ))}
                    {splits.map((s) => {
                      const value = s.paths.find((p) => p.id === assignments[id]?.[s.id])?.id ?? ''
                      return (
                        <td key={s.id}>
                          <select
                            aria-label={name + ' · ' + s.name + ' expected path'}
                            aria-invalid={!value && scope.has(id)}
                            value={value}
                            onChange={(e) =>
                              onChange(assignCases(table, [id], s.id, e.target.value))
                            }
                          >
                            <option value="">{scope.has(id) ? 'Required' : 'Unassigned'}</option>
                            {s.paths.map((p) => (
                              <option value={p.id} key={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </select>
                        </td>
                      )
                    })}
                    <td>
                      <button
                        className="cg-icon cg-delete"
                        aria-label={'Delete ' + name}
                        onClick={(e) => {
                          e.stopPropagation()
                          drop(row)
                        }}
                      >
                        <Trash2 />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {!visible.length && <div className="cg-empty">No cases match this filter.</div>}
        </div>
      )}
      {(!empty || included) && (
        <div className="cg-bar cg-status">
          <label className="cg-inline" title="Included cases are saved as this test’s coverage">
            Coverage
            <select
              value={included ? 'subset' : 'all'}
              onChange={(e) => setScope(e.target.value === 'all' ? undefined : all)}
            >
              <option value="all">All cases</option>
              <option value="subset">Custom</option>
            </select>
          </label>
          <small aria-live="polite">
            {scope.size} included · {picked.size} selected for one run
            {included && ' · New cases start excluded'}
          </small>
        </div>
      )}
      {paste && <PasteDialog table={table} close={() => setPaste(false)} add={add} />}
      {editing && (
        <ColumnDialog
          initial={editing.column}
          generate={editing.generate}
          table={table}
          context={context}
          close={() => setEditing(undefined)}
          remove={() => dropColumn(editing.column)}
          save={(c, added) =>
            add(
              added,
              columns.some((col) => col.id === c.id)
                ? columns.map((col) => (col.id === c.id ? c : col))
                : [...columns, c],
            )
          }
        />
      )}
    </section>
  )
}
