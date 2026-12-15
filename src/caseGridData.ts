import type { CaseRow, CaseTable, Cell, Column } from './caseTypes'

export const normalized = (label: string) => label.trim().toLowerCase()

export function pasteRows(text: string, columns: Column[], labeled: boolean): CaseRow[] {
  if (!text) return []
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
  return lines.map((line, index) => {
    const parts = line.split('\t')
    const label = labeled ? parts.shift()! : parts[0]
    if (parts.length > columns.length)
      throw Error(
        'Line ' + (index + 1) + ' has more inputs than columns. Add the missing columns first.',
      )
    if (label.trim().length > 150)
      throw Error('Line ' + (index + 1) + ' needs a shorter label (150 characters maximum).')
    const cells: CaseRow['cells'] = {}
    parts.forEach((value, i) => {
      const c = columns[i]
      if (value.length > 4000)
        throw Error('Line ' + (index + 1) + ' has a value longer than 4,000 characters.')
      if (c.type === 'enum' && value) {
        const option = c.options?.find((o) => normalized(o.label) === normalized(value))
        if (!option)
          throw Error('Choose a defined option for ' + c.name + ' on line ' + (index + 1) + '.')
        value = option.id
      }
      if (c.type === 'boolean') value = normalized(value)
      if (c.type === 'reference') {
        value = value.trim().replace(/^\{\{\s*(.*?)\s*\}\}$/, '$1')
        if (value && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
          throw Error('Paste a variable name for ' + c.name + ' on line ' + (index + 1) + '.')
      }
      cells[c.id] = value === '' ? { value: '', mode: 'empty' } : { value }
    })
    return { id: crypto.randomUUID(), label: label.trim() || 'Case ' + (index + 1), cells }
  })
}

export function appendCases(existing: CaseRow[], additions: CaseRow[]) {
  const names = new Set(existing.map((r) => normalized(r.label)))
  const next = new Map<string, number>()
  return [
    ...existing,
    ...additions.map((row) => {
      let label = row.label
      const key = normalized(label)
      let suffix = next.get(key) ?? 2
      while (names.has(normalized(label))) {
        const ending = ' (' + suffix++ + ')'
        label = row.label.slice(0, 150 - ending.length) + ending
      }
      names.add(normalized(label))
      next.set(key, suffix)
      return { ...row, label }
    }),
  ]
}

export function removeCase(table: CaseTable, id: string): CaseTable {
  const assignments = { ...table.assignments }
  delete assignments[id]
  return {
    ...table,
    assignments,
    included: table.included?.filter((k) => k !== id),
    dataset: { ...table.dataset, rows: table.dataset.rows.filter((row) => row.id !== id) },
  }
}

export function assignCases(table: CaseTable, ids: string[], split: string, path: string) {
  const assignments = { ...table.assignments }
  for (const id of ids) {
    const paths = { ...assignments[id] }
    if (path) paths[split] = path
    else delete paths[split]
    assignments[id] = paths
  }
  return { ...table, assignments }
}

export function cellLabel(column: Column, cell: Cell) {
  if (cell.mode === 'null') return 'Null'
  if (cell.mode === 'empty') return 'Empty'
  if (column.type === 'enum' && !cell.mode)
    return column.options?.find((o) => o.id === cell.value)?.label ?? 'Unknown option'
  return cell.value
}
