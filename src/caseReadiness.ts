import {expandCases,includedIds} from './cases'
import {isCheck,type Test} from './definition'

export type ReadinessTarget={view:'cases'|'flow';caseId?:string;filterIds?:string[]}
export type ReadinessIssue={id:string;message:string;actionLabel?:string;target?:ReadinessTarget}
export type CaseReadiness={blocking:ReadinessIssue[];tips:ReadinessIssue[]}

const plural=(n:number,one:string,many:string)=>n===1?one:many
function names(labels:string[],max=3){
 const shown=labels.slice(0,max).join(', ')
 return labels.length>max?shown+' +'+(labels.length-max)+' more':shown
}

/** Plain-English reasons the test cannot run yet, plus gentle tips, for the case editor callout. */
export function getCaseReadiness(draft:Test,timeZone:string):CaseReadiness{
 const t=draft.cases
 const blocking:ReadinessIssue[]=[]
 const tips:ReadinessIssue[]=[]
 if(!t) return {blocking,tips}
 const {dataset}=t
 const empty=!dataset.rows.length || !dataset.columns.length
 if(empty) blocking.push({id:'empty',message:'Add at least one case to run this test.',target:{view:'cases'}})
 const scope=includedIds(t)
 if(!empty && !scope.length) blocking.push({id:'none-included',message:'Include at least one case in the run.',target:{view:'cases'}})

 const rows=dataset.rows.filter(r=>scope.includes(r.id))
 for(const split of t.splits){
   const missing=rows.filter(r=>!split.paths.some(p=>p.id===t.assignments[r.id]?.[split.id]))
   if(!missing.length) continue
   const first=missing[0]
   blocking.push({
     id:'outcome:'+split.id,
     message:`${missing.length} included ${plural(missing.length,'case needs','cases need')} an expected outcome for ${split.name||'an unnamed split'} (${names(missing.map(r=>r.label||'Untitled'))}).`,
     actionLabel:'Fix '+(first.label||'case'),
     target:{view:'cases',caseId:first.id,filterIds:missing.map(r=>r.id)},
   })
 }

 const stepById=new Map(draft.steps.map(s=>[s.id,s]))
 for(const split of t.splits) for(const path of split.paths){
   const ok=path.stepIds.some(id=>{const s=stepById.get(id);return !!s && !s.disabled && isCheck(s.action)})
   if(!ok) blocking.push({id:'check:'+path.id,message:`Add an enabled check to ${path.name||'an unnamed path'}.`,actionLabel:'Open Flow',target:{view:'flow'}})
 }

 try{expandCases(draft,{timeZone})}catch(e){
   const message=(e as Error).message
   const represented=blocking.some(b=>b.message===message || b.message===message+'.')
     || (/Add a column and a case/.test(message) && blocking.some(b=>b.id==='empty'))
     || (/Choose at least one existing case/.test(message) && blocking.some(b=>b.id==='empty'||b.id==='none-included'))
     || (/Choose an outcome for/.test(message) && blocking.some(b=>b.id.startsWith('outcome:')))
   if(!represented){
     const flow=/split|path|binding|readiness check/i.test(message)
     blocking.push({id:'expand',message:/[.!?]$/.test(message)?message:message+'.',actionLabel:flow?'Open Flow':'Open cases',target:{view:flow?'flow':'cases'}})
   }
 }

 if(dataset.rows.length>0 && !Object.keys(t.bindings).length && !t.splits.length)
   tips.push({id:'unbound',message:'No columns are connected to test steps yet — bind an input or add an expected outcome so cases vary.',actionLabel:'Open Flow',target:{view:'flow'}})
 return {blocking,tips}
}
