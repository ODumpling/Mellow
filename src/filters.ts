import { z } from 'zod'
import type { Test } from './definition.ts'
import type { Summary } from './model.ts'

// Pure library filtering, shared by the dashboard and the service that stores the filters.

export const results = ['Passed', 'Failed', 'Never run'] as const
export type Result = (typeof results)[number]

/** Saved library filters. Empty strings mean "any". */
export const filters = z.object({
  search: z.string().max(200).default(''),
  folder: z.string().max(80).default(''),
  tag: z.string().max(40).default(''),
  result: z.enum(['', ...results]).default(''),
  /** Show archived tests instead of active ones. */
  archived: z.boolean().default(false),
})
export type Filters = z.infer<typeof filters>
export const noFilters: Filters = filters.parse({})

/**
 * Whether a run executed what **Run** executes for this test now: its latest published version,
 * or its current draft revision while it has never been published.
 */
export const current = (t: Test, r: Summary) =>
  r.test.id === t.id &&
  (t.published ? r.published === t.published : !r.published && r.test.version === t.version)

export function groupRuns(runs:Summary[]){
 const groups=new Map<string,Summary[]>()
 for(const r of runs){
   // A suite run groups all its tests and their cases; a test's cases group on their own.
   const key=r.suite?'suite:'+r.suite.run:r.groupId??r.id
   if(!groups.has(key))groups.set(key,[])
   groups.get(key)!.push(r)
 }
 return groups
}

/** Pick a representative report from the newest attempt per case. A partial pass
 * cannot clear another row's failure or stand in for an untested row. */
export function latestRun(t:Test,runs:Summary[],env?:string,finished=false){
 const rows=new Map<string,Summary>()
 for(const r of runs){
  if(!current(t,r)||r.env.id!==env || (finished && !['Passed','Failed'].includes(r.status)))continue
  if(!r.caseInfo)return r
  if(!rows.has(r.caseInfo.id))rows.set(r.caseInfo.id,r)
 }
 const items=[...rows.values()]
 return items.find(r=>r.status==='Failed')??items.find(r=>r.status!=='Passed')??
 (items.length>=(items[0]?.caseInfo?.total??1)?items[0]:undefined)
}

/** Latest passed or failed run of the current version on the environment. Other states are not results. */
export function lastResult(t: Test, runs: Summary[], env?: string): Result {
  const r = latestRun(t,runs,env,true)
  return r ? (r.status as Result) : 'Never run'
}

/** Folders and tags in use, sorted, for the filter menus. */
export function facets(tests: Test[]) {
  const sort = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b))
  return {
    folders: sort(new Set(tests.flatMap((t) => (t.folder ? [t.folder] : [])))),
    tags: sort(new Set(tests.flatMap((t) => t.tags ?? []))),
  }
}

/** Tests matching every filter. Name search ignores case. */
export function filterTests(tests: Test[], runs: Summary[], env: string | undefined, f: Filters) {
  const query = f.search.trim().toLowerCase()
  return tests.filter(
    (t) =>
      !!t.archived === f.archived &&
      t.name.toLowerCase().includes(query) &&
      (!f.folder || t.folder === f.folder) &&
      (!f.tag || !!t.tags?.includes(f.tag)) &&
      (!f.result || lastResult(t, runs, env) === f.result),
  )
}

/** True when any filter other than the archive view narrows the list. */
export const narrowed = (f: Filters) => !!(f.search.trim() || f.folder || f.tag || f.result)
