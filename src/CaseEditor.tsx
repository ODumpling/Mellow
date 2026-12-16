import {useEffect,useRef,useState} from 'react'
import {Bug, ChevronDown, GitFork, Info, ListPlus, Play, Table2, TriangleExclamationPoint} from 'lucide-react'
import {CaseFlow} from './CaseFlow'
import {CaseGrid} from './CaseGrid'
import {CasePreview} from './CasePreview'
import {adoptRevision,includedIds,listChanges,validateDataset} from './cases'
import {getCaseReadiness,type ReadinessIssue} from './caseReadiness'
import type {CaseTable,Dataset} from './caseTypes'
import {isCheck,newStepId,type Step,type Test} from './definition'
import type {Env} from './model'
import './caseEditor.css'

type Props={
 draft:Test
 env?:Env
 active:string
 onActive:(id:string)=>void
 api:<T>(url:string,data?:unknown,method?:string)=>Promise<T>
 onChange:(table:CaseTable|undefined,steps?:Step[])=>void
 onEdit:(id:string)=>void
 onRun:(ids:string[],debug:boolean)=>void
}
export function CaseEditor({draft,env,active,onActive,api,onChange,onEdit,onRun}:Props){
 const [lists,setLists]=useState<Dataset[]>([])
 const [flow,setFlow]=useState(false)
 const [selection,setSelection]=useState<string[]>([])
 const [filter,setFilter]=useState<string[]>()
 const [message,setMessage]=useState('')
 const [busy,setBusy]=useState(false)
 const [review,setReview]=useState(false)
 const [menu,setMenu]=useState(false)
 const menuRef=useRef<HTMLDivElement>(null)
 useEffect(()=>{
   if(!menu) return
   const down=(e:MouseEvent)=>{if(!menuRef.current?.contains(e.target as Node)) setMenu(false)}
   const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){setMenu(false);menuRef.current?.querySelector<HTMLButtonElement>('.case-menu-toggle')?.focus()}}
   document.addEventListener('mousedown',down)
   document.addEventListener('keydown',key)
   return ()=>{document.removeEventListener('mousedown',down);document.removeEventListener('keydown',key)}
 },[menu])
 const t=draft.cases
 const dataset=t?.dataset
 const saved=lists.find(l=>l.id===dataset?.id)
 async function refresh(){
   try{setLists(await api<Dataset[]>('datasets'))}catch(e){setMessage((e as Error).message)}
 }
 useEffect(()=>{void refresh()},[dataset?.id])
 function start(data:Dataset={id:newStepId(),name:'Cases',revision:0,columns:[{id:newStepId(),name:'Input',type:'text'}],rows:[]}){
   setFlow(false);setSelection([]);setFilter(undefined);setMessage('');setReview(false);setMenu(false)
   onActive(data.rows[0]?.id??'')
   onChange({dataset:data,bindings:{},splits:[],assignments:{}})
 }
 if(!t || !dataset) return <div className="row case-start">
   <button onClick={()=>start()}><ListPlus/> Run for each</button>
   {lists.length>0 && <select aria-label="Use workspace list" value="" onChange={e=>start(lists.find(l=>l.id===e.target.value))}>
     <option value="" disabled>Use workspace list…</option>
     {lists.map(l=><option key={l.id} value={l.id}>{l.name} · v{l.revision}</option>)}
   </select>}
   <span>Run these steps once per row of test data.</span>
   {message && <span className="stop">{message}</span>}
 </div>
 const zone=env?.timeZone??'UTC'
 const scope=includedIds(t)
 const ids=selection.filter(id=>scope.includes(id))
 const newer=saved && saved.revision>dataset.revision
 const {blocking,tips}=getCaseReadiness(draft,zone)
 const ready=!blocking.length
 const version=dataset.revision?'Pinned v'+dataset.revision:'Test only'
 const all=scope.length===dataset.rows.length
 const effectiveActive=dataset.rows.some(r=>r.id===active)?active:(dataset.rows[0]?.id??'')
 async function share(data:Dataset,table:CaseTable){
   setBusy(true); setMessage('')
   try{
    validateDataset(data)
    const next=await api<Dataset>('datasets/'+data.id,data,'PUT')
    onChange({...table,dataset:next})
    await refresh()
   }catch(e){setMessage((e as Error).message);await refresh()}finally{setBusy(false)}
 }
 function act(fn:()=>void){setMenu(false);fn()}
 function fix(issue:ReadinessIssue){
   const target=issue.target
   if(!target) return
   setFlow(target.view==='flow')
   if(target.caseId) onActive(target.caseId)
   if(target.filterIds) setFilter(target.filterIds)
 }
 const notes=ready?tips:blocking
 return <fieldset disabled={busy} className="case-editor">
  <div className="case-head">
   <div className="case-summary">
    <span role="img" className={'case-dot'+(ready?' ready':'')} aria-label={ready?'Ready to run':'Needs attention'} title={ready?'Ready to run':'Needs attention'}/>
    <span className="case-sentence">Running for <strong>{all?scope.length+' '+(scope.length===1?'case':'cases'):scope.length+' of '+dataset.rows.length+' cases'}</strong></span>
    <input className="case-name" aria-label="Dataset name" value={dataset.name} maxLength={150} onChange={e=>onChange({...t,dataset:{...dataset,name:e.target.value}})}/>
    <span className="case-pill">{version}</span>
   </div>
   <div className="case-switch" role="group" aria-label="Case editor view">
    <button aria-pressed={!flow} onClick={()=>{setFlow(false);setFilter(undefined)}}><Table2/> Cases · {dataset.rows.length}</button>
    <button aria-pressed={flow} onClick={()=>setFlow(true)}><GitFork/> Flow</button>
   </div>
   <div className="case-actions">
    {newer && <button className="case-review-toggle" aria-expanded={review} onClick={()=>setReview(!review)}>Review v{saved.revision}</button>}
    <div className="case-menu-wrap" ref={menuRef}>
     <button className="case-menu-toggle" aria-haspopup="menu" aria-expanded={menu} onClick={()=>setMenu(!menu)}>List <ChevronDown/></button>
     {menu && <div className="case-menu" role="menu" aria-label="List">
      <p className="case-menu-meta">{dataset.name} · {version} · Preview {zone}</p>
      <button role="menuitem" onClick={()=>act(()=>void refresh())}>Check for updates</button>
      {!newer && <button role="menuitem" disabled={!!saved && JSON.stringify(dataset)===JSON.stringify(saved)} onClick={()=>act(()=>void share(dataset,t))}>{dataset.revision?'Save new list version':'Save to workspace'}</button>}
      {dataset.revision>0 && <button role="menuitem" onClick={()=>act(()=>void share({...dataset,id:newStepId(),revision:0,name:dataset.name+' copy'},t))}>Save as copy</button>}
      <button role="menuitem" className="case-menu-danger" onClick={()=>act(()=>{
        if(t.splits.length || Object.keys(t.bindings).length) {setMessage('Remove outcome splits and unbind steps in Flow before detaching the list.');return}
        if(confirm('Remove cases from this draft? Saved workspace lists will remain available.')) onChange(undefined)
      })}>Detach</button>
     </div>}
    </div>
    <button disabled={!scope.includes(active)} onClick={()=>onRun([active],true)}><Bug/> Debug one</button>
    {ids.length>0 && <button onClick={()=>onRun(ids,false)}>Run selected ({ids.length})</button>}
    <button className="primary" disabled={!scope.length || !ready} onClick={()=>onRun(scope,false)}><Play/> Run all included ({scope.length})</button>
   </div>
  </div>
  {message && <p role="alert" className="stop">{message}</p>}
  {notes.length>0 && <section className={'case-callout'+(ready?' tip':'')} role={ready?'note':'status'} aria-label={ready?'Tips':'Before you run'}>
   {ready?<Info/>:<TriangleExclamationPoint/>}
   <ul>{notes.map(n=><li key={n.id}>
    <span>{n.message}</span>
    {n.actionLabel && n.target && <button onClick={()=>fix(n)}>{n.actionLabel}</button>}
   </li>)}</ul>
  </section>}
  {review && newer && <section className="case-review">
    <strong>Replace this draft’s list with {saved.name} v{saved.revision}?</strong>
    <p>Local list edits will be replaced. Existing case assignments stay linked by ID. Review new rows before running.</p>
    <ul>{listChanges(dataset,saved).map((s,i)=><li key={i}>{s}</li>)}</ul>
    <button onClick={()=>{
      onChange(adoptRevision(t,saved))
      setReview(false);setFilter(undefined);setSelection([])
    }}>Use this revision</button>
  </section>}
  <div className="case-body">
  {flow?<CaseFlow table={t} steps={draft.steps} onChange={onChange} active={active} onActive={onActive} onEdit={onEdit}
    onCases={ids=>{setFilter(ids);setFlow(false)}} timeZone={zone}/>:
    <div className="case-workspace">
     <CaseGrid key={filter?.join(',')??'all'} table={t} steps={draft.steps} onChange={onChange} selected={ids} onSelect={setSelection} active={active} onActive={onActive} variables={Object.keys(env?.variables??{})} timeZone={zone} initialIds={filter}/>
     <CasePreview draft={draft} caseId={effectiveActive} timeZone={zone} onEdit={onEdit} onRun={onRun}/>
    </div>}
  </div>
 </fieldset>
}

/** Compact Case badges for a step in the Test steps list: its bound column and the path it belongs to. */
export function CaseChips({table,step,active}:{table:CaseTable;step:Step;active:string}){
 const binding=table.bindings[step.id]
 const column=binding&&table.dataset.columns.find(c=>c.id===binding.columnId)
 const split=table.splits.find(sp=>sp.paths.some(p=>p.stepIds.includes(step.id)))
 const path=split?.paths.find(p=>p.stepIds.includes(step.id))
 if(!binding&&!path)return null
 const row=table.dataset.rows.find(r=>r.id===active)
 const chosen=split&&row?table.assignments[row.id]?.[split.id]:undefined
 const offroute=!!(path&&row&&chosen&&chosen!==path.id)
 return <>
  {binding&&(column
   ?<span className="chip case-chip-bind" title={'Bound to column '+column.name}>{(isCheck(step.action)?'Expect: ':['Click','Hover','Drag'].includes(step.action)?'Target: ':'Input: ')+column.name}</span>
   :<span className="chip case-chip-warn" title="The bound column was removed">Missing column</span>)}
  {split&&path&&<span className={'chip case-chip-path'+(offroute?' case-chip-offroute':'')}
   title={offroute&&row?'Not on route for '+row.label+' · '+split.name+' · '+path.name:split.name+' · '+path.name}>Path: {path.name}</span>}
 </>
}
