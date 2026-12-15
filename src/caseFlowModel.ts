import type { CaseTable, Split } from './caseTypes.ts'
import { newStepId, type Step } from './definition.ts'

export type Path = Split['paths'][number]

export function newPath(name: string, stepIds: string[] = []): Path {
  return { id: newStepId(), name, stepIds }
}

export function addOutcome(table: CaseTable, steps: Step[], visible?: Step) {
  const index = visible ? steps.indexOf(visible) : -1
  if (
    visible &&
    (index < 0 ||
      visible.action !== 'Check visible' ||
      table.splits.some((s) => s.paths.some((p) => p.stepIds.includes(visible.id))))
  ) {
    throw new Error('Choose a shared visibility check')
  }
  const paths = [newPath('Accepted'), newPath('Rejected')]
  if (visible && visible.action === 'Check visible') {
    const absent: Step = { ...visible, id: newStepId(), action: 'Check count', value: '0' }
    steps = steps.toSpliced(index + 1, 0, absent)
    paths[0] = newPath('Visible', [visible.id])
    paths[1] = newPath('Absent', [absent.id])
  }
  const base =
    visible && typeof visible.target !== 'string'
      ? visible.target.value.slice(0, 50).trim() || 'Visibility'
      : 'Expected outcome'
  let name = base
  for (let n = 2; table.splits.some((s) => s.name === name); n++) name = base + ' ' + n
  const split: Split = { id: newStepId(), name, paths }
  // Leave expectations unset until the tester chooses them.
  return { table: { ...table, splits: [...table.splits, split] }, steps, split }
}

export function moveToPath(
  table: CaseTable,
  steps: Step[],
  id: string,
  destination?: Path,
): CaseTable {
  return {
    ...table,
    splits: table.splits.map((split) => ({
      ...split,
      paths: split.paths.map((path) => {
        if (path === destination)
          return {
            ...path,
            stepIds: steps
              .filter((s) => s.id === id || path.stepIds.includes(s.id))
              .map((s) => s.id),
          }
        return path.stepIds.includes(id)
          ? { ...path, stepIds: path.stepIds.filter((key) => key !== id) }
          : path
      }),
    })),
  }
}

export function removeOutcome(table: CaseTable, split: Split, path?: Path): CaseTable {
  const splits = path
    ? table.splits.map((s) =>
        s === split ? { ...s, paths: s.paths.filter((p) => p !== path) } : s,
      )
    : table.splits.filter((s) => s !== split)
  const assignments = { ...table.assignments }
  for (const [id, values] of Object.entries(assignments)) {
    if (!path || values[split.id] === path.id) {
      const next = { ...values }
      delete next[split.id]
      assignments[id] = next
    }
  }
  return { ...table, splits, assignments }
}

// A split may resume after shared steps or another split. Keep those boundaries
// visible so a diagram never suggests a different order from the source editor.
export function flowSections(table: CaseTable, steps: Step[]) {
  const owners = new Map<string, Split>()
  for (const split of table.splits)
    for (const path of split.paths) for (const id of path.stepIds) owners.set(id, split)
  const seen = new Set<Split>()
  const sections: { split?: Split; continued: boolean; steps: Step[] }[] = []
  for (const step of steps) {
    const split = owners.get(step.id)
    const prev = sections.at(-1)
    if (prev && prev.split === split) prev.steps.push(step)
    else sections.push({ split, continued: !!split && seen.has(split), steps: [step] })
    if (split) seen.add(split)
  }
  for (const split of table.splits)
    if (!seen.has(split)) sections.push({ split, continued: false, steps: [] })
  return sections
}
