import {Bug, CircleAlert, CircleCheck, Play} from 'lucide-react'
import {useMemo} from 'react'
import {buildCasePreview,type PreviewStep} from './casePreviewModel'
import type {Test} from './definition'
import './casePreview.css'

type Props={draft:Test;caseId:string;timeZone:string;onEdit:(stepId:string)=>void;onRun:(ids:string[],debug:boolean)=>void}

const statusLabel:Record<PreviewStep['status'],string>={run:'',omitted:'Omitted',disabled:'Disabled',error:'Needs a value'}

export function CasePreview({draft,caseId,timeZone,onEdit,onRun}:Props){
 const preview=useMemo(()=>buildCasePreview(draft,caseId,timeZone),[draft,caseId,timeZone])
 if(!preview) return <aside className="case-preview case-preview-empty" aria-label="Case preview">
   <p>Add or select a case to preview its exact inputs, expected results, and steps.</p>
 </aside>
 const {row,included,canRun,expects,steps,runStepCount,hiddenCount,hiddenPaths}=preview
 return <aside className="case-preview" aria-label={'Preview of '+(row.label||'Untitled case')}>
  <header className="cp-head">
   <h3 className="cp-title" title={row.label}>{row.label||'Untitled case'}</h3>
   <span className={'cp-badge '+(included?'cp-included':'cp-excluded')}>{included?'Included':'Excluded'}</span>
   <div className="cp-actions">
    <button disabled={!canRun} onClick={()=>onRun([row.id],false)} title={canRun?'Run this case':'Fix this case before running'}><Play/> Run</button>
    <button disabled={!canRun} onClick={()=>onRun([row.id],true)} title={canRun?'Debug this case':'Fix this case before debugging'}><Bug/> Debug</button>
   </div>
  </header>

  <section className="cp-section" aria-label="Expected results">
   <h4>Expected results</h4>
   {expects.length===0?<p className="cp-muted">Runs the shared checks in this test. Add an outcome split or bind a check step to vary expectations per case.</p>:
   <ul className="cp-expects">{expects.map(e=><li key={e.id} className={'cp-expect'+(e.status==='missing'?' cp-missing':'')}>
     {e.status==='missing'?<CircleAlert aria-hidden/>:<CircleCheck aria-hidden/>}
     <div className="cp-expect-body">
      <div className="cp-expect-line"><span className="cp-expect-label">{e.label}</span><span className="cp-pill">{e.badge}</span></div>
      <p className="cp-detail">{e.detail}</p>
     </div>
   </li>)}</ul>}
  </section>

  <section className="cp-section" aria-label="Steps for this case">
   <h4>What this case looks like <span className="cp-count">{runStepCount} {runStepCount===1?'step':'steps'}</span></h4>
   <ol className="cp-steps">{steps.map(s=><li key={s.stepId}>
    <button type="button" className={'cp-step cp-'+s.status+(s.isExpectedOutcome?' cp-outcome':'')} onClick={()=>onEdit(s.stepId)}
      aria-label={(s.runNumber?'Step '+s.runNumber+': ':'')+s.summary+(statusLabel[s.status]?' ('+statusLabel[s.status]+')':'')+'. Edit step'}>
     <span className="cp-num" aria-hidden>{s.runNumber??'–'}</span>
     <span className="cp-step-body">
      <span className="cp-step-line">
       <span className="cp-summary">{s.summary}</span>
       {statusLabel[s.status] && <span className="cp-state">{statusLabel[s.status]}</span>}
       {s.outcomeLabel && <span className="cp-outcome-tag">{s.outcomeLabel}</span>}
      </span>
      {s.boundColumnName && <span className="cp-bound">
       {s.resolvedValue!==undefined && <code className="cp-value">{s.resolvedValue}</code>}
       <span className="cp-from">From: {s.boundColumnName}</span>
      </span>}
      {s.note && <span className="cp-note">{s.note}</span>}
      {s.errorMessage && <span className="cp-error-msg">{s.errorMessage}</span>}
     </span>
    </button>
   </li>)}</ol>
   {hiddenCount>0 && <p className="cp-hidden">{hiddenCount} off-route {hiddenCount===1?'step':'steps'} hidden ({hiddenPaths.join(', ')})</p>}
  </section>
 </aside>
}
