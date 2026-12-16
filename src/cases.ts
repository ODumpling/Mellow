import {copySteps, isCheck, literal, step, type Definition, type Step} from './definition.ts'
import {cellValue,validateColumn} from './caseValues.ts'
import {timeZoneSchema} from './caseSchema.ts'
import type {CaseInfo,CaseTable,Dataset,Column} from './caseTypes.ts'

function unique(items:string[],kind:string) {
 const names = items.map(s=>s.trim().toLowerCase())
 if(names.includes('')) throw Error('Enter a name for each '+kind)
 if(new Set(names).size!==names.length) throw Error('Duplicate '+kind+' — use unique names')
}
export function validateDataset(dataset:Dataset) {
 if(!dataset.name.trim()) throw Error('Name the dataset')
 if(!dataset.rows.length || !dataset.columns.length) throw Error('Add a column and a case')
 unique(dataset.rows.map(r=>r.label),'case')
 unique(dataset.rows.map(r=>r.id),'case ID')
 unique(dataset.columns.map(c=>c.name),'column')
 unique(dataset.columns.map(c=>c.id),'column ID')
 for(const c of dataset.columns) validateColumn(c)
}
export function includedIds(t:CaseTable) {
 return t.included ?? t.dataset.rows.map(r=>r.id)
}
function validateStructure(t:CaseTable,steps:Step[]){
 validateDataset(t.dataset)
 const stepById=new Map(steps.map(s=>[s.id,s]))
 const members=new Set<string>()
 unique(t.splits.map(s=>s.id),'split ID')
 for(const split of t.splits){
   if(!split.name.trim() || split.paths.length<2) throw Error('Name each split and add at least two paths')
   unique(split.paths.map(p=>p.id),'path ID')
   unique(split.paths.map(p=>p.name),'path')
   for(const path of split.paths){
     for(const id of path.stepIds){
       if(!stepById.has(id)) throw Error(path.name+' refers to a deleted step')
       if(members.has(id)) throw Error('A step can belong to only one path')
       members.add(id)
     }
     if(!path.stepIds.some(id=>{const s=stepById.get(id)!; return !s.disabled && isCheck(s.action)}))
       throw Error('Add an enabled check to '+path.name)
   }
 }
 for(const [id,b] of Object.entries(t.bindings)){
   const s=stepById.get(id)
   if(!s || !t.dataset.columns.some(c=>c.id===b.columnId)) throw Error('A binding refers to a removed step or column')
   if(s.action==='Upload file') throw Error('Remove the value binding from '+s.action)
 }
 const ids=includedIds(t)
 for(const split of t.splits){
   const pathSteps=split.paths.flatMap(p=>p.stepIds)
   const group=steps.filter(s=>pathSteps.includes(s.id))
   if(group.some(s=>s.action==='Check visible') && group.some(s=>s.action==='Check count'&&s.value==='0')){
     const before=steps.slice(0,steps.indexOf(group[0]))
     if(!before.some(s=>!members.has(s.id)&&!s.disabled&&isCheck(s.action)&&!(s.action==='Check count'&&s.value==='0')))
       throw Error('Add an enabled shared readiness check before '+split.name+' to confirm the page has loaded')
   }
 }
 unique(ids,'included case ID')
 if(!ids.length || ids.some(id=>!t.dataset.rows.some(r=>r.id===id))) throw Error('Choose at least one existing case')
}
export const targetBindActions=['Click','Check visible','Hover','Drag'] as const
export function applyTargetBinding(current:string,value:string){
 return /\{\{[^}]+\}\}/.test(current)?current.replace(/\{\{[^}]+\}\}/g,()=>value):value
}
function bind(s:Step,c:Column,v:string|null):Step[] {
 if(v===null){
   if(!['Fill','Select','Press'].includes(s.action)) throw Error('Only an input step can be omitted')
   return []
 }
 if(!v && s.action!=='Fill' && s.action!=='Check value') throw Error('Enter a value for '+s.action)
 const url=s.action==='Open'||s.action==='Check URL'
 const targetBind=(targetBindActions as readonly string[]).includes(s.action)
 const template=!url && !targetBind && !['Check count','Check request'].includes(s.action)
 if(!template && c.type==='reference') throw Error('Environment references cannot be used in '+s.action)
 const next=url
   ? {...s,target:v}
   : targetBind && typeof s.target!=='string'
     ? {...s,target:{...s.target,value:applyTargetBinding(s.target.value,v)}}
     : {...s,value:template && c.type!=='reference'?literal(v):v}
 const parsed=step.safeParse(next)
 if(!parsed.success) throw Error(parsed.error.issues[0].message)
 return [parsed.data]
}
type Options={ids?:string[];at?:number;timeZone?:string}
export function expandCases<T extends Definition>(test:T,{ids,at=Date.now(),timeZone='UTC'}:Options={}):{test:T;caseInfo?:CaseInfo}[] {
 const {cases:t,...base}=test
 if(!t) {
   if(ids) throw Error('This test has no cases')
   return [{test}]
 }
 timeZoneSchema.parse(timeZone)
 validateStructure(t,test.steps)
 const included=new Set(includedIds(t))
 if(ids && (!ids.length||ids.some(id=>!included.has(id)) || new Set(ids).size!==ids.length)) throw Error('Choose cases from the included rows')
 const selected=ids?new Set(ids):included
 const columns=new Map(t.dataset.columns.map(c=>[c.id,c]))
 return t.dataset.rows.filter(r=>selected.has(r.id)).map(row=>{
   try{
     const skip=new Set<string>()
     const paths=t.splits.map(split=>{
       const chosen=split.paths.find(p=>p.id===t.assignments[row.id]?.[split.id])
       if(!chosen) throw Error('Choose an outcome for '+split.name)
       for(const p of split.paths) if(p!==chosen) for(const id of p.stepIds) skip.add(id)
       return chosen.name
     })
     const inputs:Record<string,string>=Object.create(null)
     let relative=false
     const steps=test.steps.flatMap(s=>{
       if(skip.has(s.id)) return []
       const b=t.bindings[s.id]
       if(!b || s.disabled) return [s]
       const c=columns.get(b.columnId)!
       const cell=row.cells[c.id]
       if(!cell) throw Error('Enter a value for '+c.name)
       try {
         if(c.type==='reference' && cell.mode==='raw') throw Error('Use a variable name')
         const value=cellValue(c,cell,at,timeZone,b.format)
         if(c.type==='date' && !cell.mode && /^(today|tomorrow|yesterday)/i.test(cell.value)) relative=true
         // A report should never provide a second copy of a potentially sensitive Fill or URL.
         const safe=c.type==='reference'||['date','datetime','decimal','integer','boolean'].includes(c.type) && !cell.mode
         inputs[c.name]=value===null?'Omitted':value===''?'Empty':safe?value:'[provided]'
         return bind(s,c,value)
       } catch(error){ throw Error(c.name+' — '+(error as Error).message) }
     })
     if(!steps.some(s=>!s.disabled)) throw Error('Add an enabled step')
     return {test:{...(base as Definition),steps} as T,caseInfo:{id:row.id,label:row.label,paths,inputs,at,timeZone,total:included.size, relative}}
   } catch(error){throw Error(row.label+' — '+(error as Error).message)}
 })
}
export function validateCases(test:Definition):void {expandCases(test)}
export function copyDefinition<T extends Definition>(test:T):T{
 const steps=copySteps(test.steps)
 const ids=new Map(test.steps.map((s,i)=>[s.id,steps[i].id]))
 const cases=structuredClone(test.cases)
 if(cases){
   cases.bindings=Object.fromEntries(Object.entries(cases.bindings).map(([id,v])=>[ids.get(id)??id,v]))
   for(const split of cases.splits) for(const path of split.paths) path.stepIds=path.stepIds.map(id=>ids.get(id)??id)
 }
 return {...test,steps,...(cases&&{cases})}
}
/** Describe how a saved list revision differs from the draft's pinned copy, matching by ID. */
export function listChanges(before:Dataset,after:Dataset){
 const lines:string[]=[]
 function compare<T extends {id:string}>(kind:string,old:T[],next:T[],name:(value:T)=>string){
  for(const item of old){
    const current=next.find(n=>n.id===item.id)
    if(!current) lines.push('Remove '+kind+' '+name(item))
    else if(JSON.stringify(item)!==JSON.stringify(current))
      lines.push('Update '+kind+' '+name(item)+(name(item)!==name(current)?' → '+name(current):''))
  }
  for(const item of next) if(!old.some(n=>n.id===item.id)) lines.push('Add '+kind+' '+name(item))
 }
 compare('column',before.columns,after.columns,c=>c.name)
 compare('case',before.rows,after.rows,r=>r.label)
 return lines
}
/** Pin a newer list revision. Removed rows leave the scope and assignments. Added rows join an
 * All-cases scope, which then needs their outcomes before running, but start excluded from a
 * Selected scope. */
export function adoptRevision(t:CaseTable,saved:Dataset):CaseTable{
 const remaining=new Set(saved.rows.map(r=>r.id))
 return {
   ...t,
   dataset:saved,
   included:t.included?.filter(id=>remaining.has(id)),
   assignments:Object.fromEntries(Object.entries(t.assignments).filter(([id])=>remaining.has(id))),
 }
}
