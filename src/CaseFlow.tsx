import { useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  GitFork,
  ListFilter,
  Pencil,
  Plus,
  Route,
  Trash2,
} from 'lucide-react'
import type { CaseTable, Split } from './caseTypes.ts'
import { describeStepTarget, isCheck, type Step } from './definition.ts'
import { describeStep } from './editor.ts'
import { cellValue, formatsFor } from './caseValues.ts'
import {
  addOutcome,
  flowSections,
  moveToPath,
  newPath,
  removeOutcome,
  type Path,
} from './caseFlowModel.ts'
import './caseFlow.css'

type Props = {
  table: CaseTable
  steps: Step[]
  onChange: (table: CaseTable, steps?: Step[]) => void
  active: string
  onActive: (id: string) => void
  onEdit: (stepId: string) => void
  onCases: (ids: string[]) => void
  timeZone: string
}

export function CaseFlow({
  table,
  steps,
  onChange,
  active: requested,
  onActive,
  onEdit,
  onCases,
  timeZone,
}: Props) {
  const {
    splits,
    assignments,
    dataset: { rows, columns },
  } = table
  // Always preview a real case when the table has rows, even if the requested one was removed.
  const active = rows.some((r) => r.id === requested) ? requested : (rows[0]?.id ?? '')
  const [expanded, setExpanded] = useState<string | null>(null)
  const focusSplit = useRef('')
  const selected = expanded === null ? splits[0]?.id : expanded
  const row = rows.find((r) => r.id === active)
  const at = Date.now()
  const paths = splits.flatMap((s) => s.paths)
  const shared = steps.filter((s) => !paths.some((p) => p.stepIds.includes(s.id)))
  const sections = flowSections(table, steps)
  const number = (s: Step) => steps.indexOf(s) + 1

  function add(visible?: Step) {
    const result = addOutcome(table, steps, visible)
    focusSplit.current = result.split.id
    setExpanded(result.split.id)
    onChange(result.table, visible ? result.steps : undefined)
  }

  function update(split: Split, changes: Partial<Split>) {
    onChange({ ...table, splits: splits.map((s) => (s === split ? { ...split, ...changes } : s)) })
  }

  function remove(split: Split, path?: Path) {
    const count = (path ? [path] : split.paths).flatMap((p) => p.stepIds).length
    if (
      !window.confirm(
        'Remove ' +
          (path ? 'path ' : 'split ') +
          (path ?? split).name +
          ' and clear its assignments? ' +
          (count
            ? 'All ' +
              count +
              ' affected steps will run as shared steps. Review conflicting checks before running.'
            : ''),
      )
    )
      return
    if (!path) setExpanded(null)
    onChange(removeOutcome(table, split, path))
  }

  function card(step: Step, path?: Path, split?: Split) {
    const binding = table.bindings[step.id]
    const column = columns.find((c) => c.id === binding?.columnId)
    const formats = column ? formatsFor(column) : []
    const url = step.action === 'Open' || step.action === 'Check URL'
    const targetBind = ['Click', 'Check visible', 'Hover', 'Drag'].includes(step.action)
    const label = 'step ' + number(step)
    const bindable = step.action !== 'Upload file'
    const check = isCheck(step.action)
    const summary = binding
      ? step.action + (url ? '' : ' · ' + describeStepTarget(step))
      : describeStep(step)
    function bind(columnId: string, format?: string) {
      const bindings = { ...table.bindings }
      if (columnId) bindings[step.id] = format ? { columnId, format } : { columnId }
      else delete bindings[step.id]
      onChange({ ...table, bindings })
    }
    function preview() {
      if (!column) return 'Missing column'
      if (!bindable) return 'Remove incompatible binding'
      if (!row) return 'Choose a case'
      if (split && assignments[row.id]?.[split.id] !== path?.id) return 'Off route'
      if (step.disabled) return 'Skipped'
      if (
        column.type === 'reference' &&
        (url || targetBind || step.action === 'Check count' || step.action === 'Check request')
      )
        return 'Incompatible reference'
      const cell = row.cells[column.id]
      if (!cell) return 'Missing input'
      try {
        const value = cellValue(column, cell, at, timeZone, binding.format)
        if (value === null) return check || url ? 'Expected value required' : 'Omit step'
        if (value === '')
          return step.action === 'Fill'
            ? 'Clear field'
            : step.action === 'Check value'
              ? 'Expect empty'
              : 'Value required'
        if (step.action === 'Check count' && !/^\d{1,4}$/.test(value)) return 'Invalid count'
        if (step.action === 'Check request' && !/^[1-5](\d\d|xx)$/.test(value))
          return 'Invalid status'
        return value
      } catch {
        return 'Invalid input or format'
      }
    }
    return (
      <div key={step.id} className="cf-step">
        <div className="cf-line">
          <span className="cf-index">{number(step)}</span>
          <button
            type="button"
            className="cf-edit"
            aria-label={'Edit ' + label + ' · ' + summary}
            onClick={() => onEdit(step.id)}
          >
            {check && <CircleCheck />}
            <span>{summary}</span>
            <Pencil />
          </button>
          {step.disabled && <span className="cf-warning">Disabled</span>}
        </div>
        <div className="cf-line cf-controls">
          {(bindable || binding) && (
            <select
              aria-label={
                'Bind ' +
                (url ? 'URL' : targetBind ? 'target' : check ? 'expected value' : 'input') +
                ' for ' +
                label
              }
              value={binding?.columnId ?? ''}
              onChange={(e) => bind(e.target.value)}
            >
              <option value="">
                {binding
                  ? 'Use recorded value'
                  : url
                    ? 'Bind URL…'
                    : targetBind
                      ? 'Bind target…'
                      : check
                        ? 'Bind expectation…'
                        : 'Bind input…'}
              </option>
              {binding && !column && (
                <option disabled value={binding.columnId}>
                  Missing column
                </option>
              )}
              {bindable &&
                columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </select>
          )}
          {binding && column && (formats.length > 0 || binding.format) && (
            <select
              aria-label={'Format for ' + label}
              value={binding.format ?? ''}
              onChange={(e) => bind(column.id, e.target.value)}
            >
              <option value="">Default format</option>
              {binding.format && !formats.includes(binding.format) && (
                <option disabled value={binding.format}>
                  Unknown format
                </option>
              )}
              {formats.map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
          )}
          {binding && <span className="cf-value">{preview()}</span>}
          {paths.length > 0 && (
            <select
              aria-label={'Path for ' + label}
              value={path && split ? split.id + '/' + path.id : ''}
              onChange={(e) => {
                const [sid, pid] = e.target.value.split('/')
                const dest = splits.find((s) => s.id === sid)?.paths.find((p) => p.id === pid)
                if (dest) setExpanded(sid)
                onChange(moveToPath(table, steps, step.id, dest))
              }}
            >
              <option value="">Shared</option>
              {splits.map((s) => (
                <optgroup key={s.id} label={s.name}>
                  {s.paths.map((p) => (
                    <option key={p.id} value={s.id + '/' + p.id}>
                      {p.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}
          {!path && step.action === 'Check visible' && (
            <button type="button" onClick={() => add(step)}>
              <GitFork />
              Visible / Absent
            </button>
          )}
        </div>
      </div>
    )
  }

  function fork(split: Split, part: Step[], continued: boolean) {
    const open = selected === split.id
    const current = split.paths.find((p) => p.id === assignments[active]?.[split.id])
    const members = (path: Path) => rows.filter((r) => assignments[r.id]?.[split.id] === path.id)
    const missing = rows.filter(
      (r) => !split.paths.some((p) => p.id === assignments[r.id]?.[split.id]),
    )
    return (
      <div className="cf-fork" key={split.id + (continued ? '/' + part[0].id : '')}>
        <div className="cf-line cf-title">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setExpanded(open ? '' : split.id)}
          >
            {open ? <ChevronDown /> : <ChevronRight />}
            <GitFork />
            {open && !continued ? 'Expected outcome' : split.name}
            {continued ? ' (continued)' : ''}
          </button>
          {open && !continued && (
            <>
              <input
                aria-label="Split name"
                maxLength={150}
                ref={(el) => {
                  if (el && focusSplit.current === split.id) {
                    focusSplit.current = ''
                    el.focus()
                    el.select()
                  }
                }}
                value={split.name}
                placeholder="Split name"
                onChange={(e) => update(split, { name: e.target.value })}
              />
              <button
                type="button"
                onClick={() =>
                  update(split, {
                    paths: [...split.paths, newPath('Path ' + (split.paths.length + 1))],
                  })
                }
              >
                <Plus />
                Path
              </button>
              <button
                type="button"
                aria-label={'Remove split ' + split.name}
                onClick={() => remove(split)}
              >
                <Trash2 />
              </button>
            </>
          )}
          {!open &&
            split.paths.map((p) => (
              <span key={p.id} className={current === p ? 'cf-value' : ''}>
                {current === p && <Check />}
                {p.name} · {members(p).length}
              </span>
            ))}
        </div>
        {open && !continued && (
          <div className="cf-line cf-assign">
            {row && (
              <label>
                {row.label} expects{' '}
                <select
                  value={current?.id ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...table,
                      assignments: {
                        ...assignments,
                        [active]: { ...assignments[active], [split.id]: e.target.value },
                      },
                    })
                  }
                >
                  <option disabled value="">
                    Choose path…
                  </option>
                  {split.paths.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {missing.length > 0 && (
              <button
                type="button"
                className="cf-warning"
                onClick={() => onCases(missing.map((r) => r.id))}
              >
                <ListFilter />
                {missing.length} unassigned
              </button>
            )}
          </div>
        )}
        {open &&
          !continued &&
          split.paths.some((p) =>
            steps.some(
              (s) => p.stepIds.includes(s.id) && s.action === 'Check count' && s.value === '0',
            ),
          ) && (
            <div className="cf-note">
              <strong>Before checking absence</strong>, add shared, enabled checks to confirm the
              active role and verify the menu is ready. Use a stable test ID that also matches
              hidden elements. A hidden item still counts as present.
            </div>
          )}
        {open && (
          <div className="cf-branches">
            {split.paths.map((path) => {
              const cases = members(path)
              const local = part.filter((s) => path.stepIds.includes(s.id))
              const checked = steps.some(
                (s) => path.stepIds.includes(s.id) && isCheck(s.action) && !s.disabled,
              )
              return (
                <div
                  role="group"
                  aria-label={path.name}
                  key={path.id}
                  className={'cf-path' + (current === path ? ' cf-current' : '')}
                >
                  <div className="cf-line">
                    {current === path && (
                      <span className="cf-active">
                        <Check />
                        Route
                      </span>
                    )}
                    {continued ? (
                      <strong>{path.name}</strong>
                    ) : (
                      <input
                        aria-label={'Path ' + (split.paths.indexOf(path) + 1) + ' name'}
                        value={path.name}
                        placeholder="Path name"
                        maxLength={150}
                        onChange={(e) =>
                          update(split, {
                            paths: split.paths.map((p) =>
                              p === path ? { ...p, name: e.target.value } : p,
                            ),
                          })
                        }
                      />
                    )}
                    {!continued && split.paths.length > 2 && (
                      <button
                        type="button"
                        aria-label={'Remove path ' + path.name}
                        onClick={() => remove(split, path)}
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="cf-members"
                    disabled={!cases.length}
                    onClick={() => onCases(cases.map((r) => r.id))}
                    aria-label={
                      'Show ' +
                      cases.length +
                      (cases.length === 1 ? ' case for ' : ' cases for ') +
                      path.name +
                      ' · ' +
                      cases.map((r) => r.label).join(', ')
                    }
                  >
                    <ListFilter />
                    {cases.length} {cases.length === 1 ? 'case' : 'cases'}
                    {cases.length > 8 && <span>{cases.map((r) => r.label).join(', ')}</span>}
                  </button>
                  {cases.length > 0 && cases.length <= 8 && (
                    <div className="cf-cases" role="group" aria-label={'Cases for ' + path.name}>
                      {cases.map((r) => (
                        <button
                          type="button"
                          key={r.id}
                          className={'cf-case' + (r.id === active ? ' cf-case-on' : '')}
                          aria-pressed={r.id === active}
                          title={'Preview ' + r.label + '’s route'}
                          onClick={() => onActive(r.id)}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {local.map((s) => card(s, path, split))}
                  {!local.length && path.stepIds.length > 0 && <span>No steps here</span>}
                  {!continued && (
                    <>
                      {!checked && (
                        <span className="cf-warning">Add an enabled check to this path.</span>
                      )}
                      <select
                        value=""
                        aria-label={'Add shared step to ' + path.name}
                        disabled={!shared.length}
                        onChange={(e) => onChange(moveToPath(table, steps, e.target.value, path))}
                      >
                        <option value="" disabled>
                          {shared.length ? '＋ Add shared step…' : 'No shared steps'}
                        </option>
                        {shared.map((s) => (
                          <option key={s.id} value={s.id}>
                            {number(s)} · {s.action} {describeStepTarget(s)}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="case-flow" role="region" aria-label="Case flow">
      <div className="cf-line cf-start">
        <Route />
        <strong>For each {table.dataset.name}</strong>
        <label>
          Preview{' '}
          <select value={row?.id ?? ''} onChange={(e) => onActive(e.target.value)}>
            <option disabled value="">
              Choose case…
            </option>
            {rows.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
                {table.included && !table.included.includes(r.id) ? ' (excluded)' : ''}
              </option>
            ))}
          </select>
        </label>
        <span>{timeZone}</span>
        <button type="button" onClick={() => add()}>
          <GitFork />
          Add split
        </button>
      </div>
      {!steps.length && <div className="cf-note">Add steps in the source editor below.</div>}
      {sections.map(({ split, steps: part, continued }) =>
        split ? (
          fork(split, part, continued)
        ) : (
          <details open className="cf-shared" key={'shared/' + part[0].id}>
            <summary>
              Shared · {part.length} {part.length === 1 ? 'step' : 'steps'}
            </summary>
            {part.map((s) => card(s))}
          </details>
        ),
      )}
    </div>
  )
}
