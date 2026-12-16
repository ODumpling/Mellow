import {applyTargetBinding,expandCases,includedIds,targetBindActions} from './cases.ts'
import {cellValue} from './caseValues.ts'
import type {CaseRow} from './caseTypes.ts'
import {describeStepTarget,isCheck,type Step,type Test} from './definition.ts'
import {describeStep} from './editor.ts'

export type ExpectedItem={id:string;label:string;badge:string;status:'ok'|'missing';detail:string}
export type PreviewStatus='run'|'omitted'|'disabled'|'error'
export type PreviewStep={
 stepId:string
 action:Step['action']
 target:string
 summary:string
 status:PreviewStatus
 runNumber:number|null
 boundColumnName?:string
 resolvedValue?:string
 note?:string
 errorMessage?:string
 isExpectedOutcome:boolean
 outcomeLabel?:string
}
export type CasePreviewData={
 row:CaseRow
 included:boolean
 canRun:boolean
 expects:ExpectedItem[]
 steps:PreviewStep[]
 runStepCount:number
 hiddenCount:number
 hiddenPaths:string[]
}

const inputActions=['Fill','Select','Press']
const urlActions=['Open','Check URL']

/** The step as it would run with `value` substituted, for a readable summary. */
function substitute(s:Step,value:string):Step{
 if(urlActions.includes(s.action)) return {...s,target:value} as Step
 if((targetBindActions as readonly string[]).includes(s.action) && typeof s.target!=='string')
   return {...s,target:{...s.target,value:applyTargetBinding(s.target.value,value)}} as Step
 return {...s,value} as Step
}

type Resolved={value:string|null;raw:boolean}|{error:string}
/** Mirrors the binding rules in expandCases without throwing. */
function resolveBinding(draft:Test,s:Step,row:CaseRow,at:number,timeZone:string):{column:string;result:Resolved}|undefined{
 const t=draft.cases!
 const b=t.bindings[s.id]
 if(!b) return undefined
 const c=t.dataset.columns.find(col=>col.id===b.columnId)
 if(!c) return {column:'removed column',result:{error:'The bound column was removed'}}
 const cell=row.cells[c.id]
 if(!cell) return {column:c.name,result:{error:'Enter a value for '+c.name}}
 try{
   if(c.type==='reference' && cell.mode==='raw') throw Error('Use a variable name')
   const value=cellValue(c,cell,at,timeZone,b.format)
   if(c.type==='reference' && (urlActions.includes(s.action) || (targetBindActions as readonly string[]).includes(s.action) || s.action==='Check count' || s.action==='Check request'))
     throw Error('Environment references cannot be used in '+s.action)
   if(value===null && !inputActions.includes(s.action)) throw Error('Only an input step can be omitted')
   if(value==='' && s.action!=='Fill' && s.action!=='Check value') throw Error('Enter a value for '+s.action)
   return {column:c.name,result:{value,raw:cell.mode==='raw'}}
 }catch(e){return {column:c.name,result:{error:(e as Error).message}}}
}

/** What one case expects and the exact steps it runs, for the live preview beside the case grid. */
export function buildCasePreview(draft:Test,caseId:string,timeZone:string,at=Date.now()):CasePreviewData|null{
 const t=draft.cases
 if(!t) return null
 const row=t.dataset.rows.find(r=>r.id===caseId)
 if(!row) return null
 const included=includedIds(t).includes(row.id)
 let canRun=false
 if(included) try{expandCases(draft,{ids:[row.id],at,timeZone});canRun=true}catch{/* not runnable yet */}

 const stepById=new Map(draft.steps.map(s=>[s.id,s]))
 const onRoute=new Map<string,string>() // step id → chosen path name
 const offRoute=new Map<string,string>() // step id → off-route path name
 const expects:ExpectedItem[]=[]
 for(const split of t.splits){
   const chosen=split.paths.find(p=>p.id===t.assignments[row.id]?.[split.id])
   for(const p of split.paths) for(const id of p.stepIds) (p===chosen?onRoute:offRoute).set(id,p.name||'Unnamed path')
   if(chosen){
     const checks=chosen.stepIds.map(id=>stepById.get(id)).filter((s):s is Step=>!!s && !s.disabled && isCheck(s.action))
     expects.push({id:split.id,label:split.name||'Unnamed split',badge:chosen.name||'Unnamed path',status:'ok',
       detail:checks.length?checks.map(describeStep).join('; '):'No enabled checks in this path.'})
   }else expects.push({id:split.id,label:split.name||'Unnamed split',badge:'Required',status:'missing',detail:'Choose an expected outcome for this case.'})
 }

 const hiddenPaths:string[]=[]
 let hiddenCount=0
 let runStepCount=0
 const steps:PreviewStep[]=[]
 for(const s of draft.steps){
   const off=offRoute.get(s.id)
   if(off!==undefined){
     hiddenCount++
     if(!hiddenPaths.includes(off)) hiddenPaths.push(off)
     continue
   }
   const outcomeLabel=onRoute.get(s.id)
   const bound=resolveBinding(draft,s,row,at,timeZone)
   const item:PreviewStep={stepId:s.id,action:s.action,target:describeStepTarget(s),summary:describeStep(s),status:s.disabled?'disabled':'run',
     runNumber:null,isExpectedOutcome:outcomeLabel!==undefined,...(outcomeLabel!==undefined&&{outcomeLabel})}
   if(bound) item.boundColumnName=bound.column
   if(bound && !s.disabled){
     const r=bound.result
     if('error' in r){item.status='error';item.errorMessage=r.error}
     else if(r.value===null){item.status='omitted';item.note='Omitted (null) — step skipped'}
     else{
       item.summary=describeStep(substitute(s,r.value))
       if(r.value==='' && s.action==='Fill') item.resolvedValue='Clear field'
       else item.resolvedValue=r.value===''?'(empty)':r.value
       if(r.raw) item.note='Deliberate invalid input'
     }
     if(isCheck(s.action)){
       const ok=!('error' in r) && r.value!==null
       expects.push({id:s.id,label:describeStepTarget(s)||s.action,
         badge:'error' in r?'Needs value':r.value===null?'Omitted':r.value===''?'(empty)':r.value,
         status:ok?'ok':'missing',detail:'Bound to column '+bound.column})
     }
   }
   if(item.status==='run') item.runNumber=++runStepCount
   steps.push(item)
 }
 return {row,included,canRun,expects,steps,runStepCount,hiddenCount,hiddenPaths}
}
