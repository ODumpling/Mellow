import { z } from 'zod'
import type { CaseTable, Dataset } from './caseTypes.ts'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).refine(s => !(s in Object.prototype), 'Reserved identifier')
const name = z.string().max(150)
const value = z.string().max(4000)
const column = z.object({
 id, name, type:z.enum(['text','integer','decimal','date','datetime','boolean','enum','reference']),
 min:value.optional(), max:value.optional(), step:value.optional(), precision:z.number().int().min(0).max(100).optional(),
 exclusiveMin:z.boolean().optional(), exclusiveMax:z.boolean().optional(), pattern:value.optional(),
 options:z.array(z.object({id,label:name})).max(500).optional()
})
const cell = z.object({value,mode:z.enum(['empty','null','raw']).optional()})
export const datasetSchema = z.object({
 id, name, revision:z.number().int().nonnegative(),
 columns:z.array(column).max(100), rows:z.array(z.object({id,label:name,cells:z.record(id,cell)})).max(1000)
}) satisfies z.ZodType<Dataset>
export const caseSchema = z.object({
 dataset:datasetSchema, included:z.array(id).max(1000).optional(),
 bindings:z.record(id,z.object({columnId:id,format:name.optional()})),
 splits:z.array(z.object({id,name,paths:z.array(z.object({id,name,stepIds:z.array(id).max(200)})).max(200)})).max(100),
 assignments:z.record(id,z.record(id,id))
}) satisfies z.ZodType<CaseTable>
export const timeZoneSchema = z.string().max(100).refine(timeZone=>{
 try {new Intl.DateTimeFormat('en',{timeZone});return true} catch {return false}
},'Choose a valid time zone, e.g. Europe/London')
