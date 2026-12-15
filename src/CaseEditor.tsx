import {useEffect,useState} from 'react'
import {Bug, GitFork, ListPlus, Play, Table2} from 'lucide-react'
import {CaseFlow} from './CaseFlow'
import {CaseGrid} from './CaseGrid'
import {adoptRevision,expandCases,includedIds,listChanges,validateDataset} from './cases'
import type {CaseTable,Dataset} from './caseTypes'
import {newStepId,type Step,type Test} from './definition'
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
 const t=draft.cases
 const dataset=t?.dataset
 const saved=lists.find(l=>l.id===dataset?.id)
 async function refresh(){
   try{setLists(await api<Dataset[]>('datasets'))}catch(e){setMessage((e as Error).message)}
 }
 useEffect(()=>{void refresh()},[dataset?.id])
 function start(data:Dataset={id:newStepId(),name:'Cases',revision:0,columns:[{id:newStepId(),name:'Input',type:'text'}],rows:[]}){
   setFlow(false);setSelection([]);setFilter(undefined);setMessage('');setReview(false)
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
 let issue=''
 try {expandCases(draft,{timeZone:zone})}catch(e){issue=(e as Error).message}
 async function share(data:Dataset,table:CaseTable){
   setBusy(true); setMessage('')
   try{
    validateDataset(data)
    const next=await api<Dataset>('datasets/'+data.id,data,'PUT')
    onChange({...table,dataset:next})
    await refresh()
   }catch(e){setMessage((e as Error).message);await refresh()}finally{setBusy(false)}
 }
 return <fieldset disabled={busy} className="case-editor">
  <div className="row case-head">
   <ListPlus/><strong>Run for each</strong>
   <input aria-label="Dataset name" value={dataset.name} maxLength={150} onChange={e=>onChange({...t,dataset:{...dataset,name:e.target.value}})}/>
   <span>{dataset.revision?'Pinned v'+dataset.revision:'Test only'}</span>
   <div className="grow"/>
   <button onClick={()=>void refresh()}>Check for updates</button>
   {newer ? <button onClick={()=>setReview(!review)}>Review v{saved.revision}</button>:
   <button disabled={!!saved && JSON.stringify(dataset)===JSON.stringify(saved)} onClick={()=>void share(dataset,t)}>{dataset.revision?'Save new list version':'Save to workspace'}</button>}
   {dataset.revision>0 && <button onClick={()=>void share({...dataset,id:newStepId(),revision:0,name:dataset.name+' copy'},t)}>Save as copy</button>}
   <button onClick={()=>{
     if(t.splits.length || Object.keys(t.bindings).length) {setMessage('Remove outcome splits and unbind steps in Flow before detaching the list.');return}
     if(confirm('Remove cases from this draft? Saved workspace lists will remain available.')) onChange(undefined)
   }}>Detach</button>
  </div>
  {message && <p role="alert" className="stop">{message}</p>}
  {review && newer && <section className="case-review">
    <strong>Replace this draft’s list with {saved.name} v{saved.revision}?</strong>
    <p>Local list edits will be replaced. Existing case assignments stay linked by ID. Review new rows before running.</p>
    <ul>{listChanges(dataset,saved).map((s,i)=><li key={i}>{s}</li>)}</ul>
    <button onClick={()=>{
      onChange(adoptRevision(t,saved))
      setReview(false);setFilter(undefined);setSelection([])
    }}>Use this revision</button>
  </section>}
  <div className="row case-nav">
   <button aria-pressed={!flow} onClick={()=>{setFlow(false);setFilter(undefined)}}><Table2/> Cases · {dataset.rows.length}</button>
   <button aria-pressed={flow} onClick={()=>setFlow(true)}><GitFork/> Flow</button>
   <div className="grow"/>
   <span>Preview · {zone}</span>
   <button disabled={!scope.includes(active)} onClick={()=>onRun([active],true)}><Bug/> Debug one</button>
   <button disabled={!ids.length} onClick={()=>onRun(ids,false)}>Run selected ({ids.length})</button>
   <button className="primary" disabled={!scope.length || !!issue} onClick={()=>onRun(scope,false)}><Play/> Run all included ({scope.length})</button>
  </div>
  {flow?<CaseFlow table={t} steps={draft.steps} onChange={onChange} active={active} onActive={onActive} onEdit={onEdit}
    onCases={ids=>{setFilter(ids);setFlow(false)}} timeZone={zone}/>:
    <CaseGrid key={filter?.join(',')??'all'} table={t} onChange={onChange} selected={ids} onSelect={setSelection} active={active} onActive={onActive} variables={Object.keys(env?.variables??{})} timeZone={zone} initialIds={filter}/>}
  {issue && <p role="status" className="case-issue">{issue}</p>}
 </fieldset>
}
