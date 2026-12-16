import {test} from 'node:test'
import assert from 'node:assert/strict'
import {buildCasePreview} from '../src/casePreviewModel.ts'
import type {CaseTable,Cell} from '../src/caseTypes.ts'
import {SCHEMA_VERSION,type Step,type Test} from '../src/definition.ts'

const at=Date.parse('2026-03-10T12:00:00Z')
const steps:Step[]=[
 {id:'open',action:'Open',target:'/login',value:''},
 {id:'user',action:'Fill',target:{by:'label',value:'Email'},value:''},
 {id:'pass',action:'Fill',target:{by:'label',value:'Password'},value:''},
 {id:'date',action:'Fill',target:{by:'label',value:'Start date'},value:''},
 {id:'submit',action:'Click',target:{by:'role',role:'button',value:'Sign in'},value:''},
 {id:'ready',action:'Check visible',target:{by:'role',role:'main',value:'App'},value:''},
 {id:'ok',action:'Check visible',target:{by:'role',role:'heading',value:'Welcome'},value:''},
 {id:'err',action:'Check text',target:{by:'role',role:'alert',value:'Error'},value:'Invalid login'},
 {id:'errHint',action:'Check visible',target:{by:'text',value:'Try again'},value:''},
]
const cols=[
 {id:'c-user',name:'Email',type:'text' as const},
 {id:'c-pass',name:'Password',type:'reference' as const},
 {id:'c-date',name:'Start',type:'date' as const},
]
function draft(cells:Record<string,Record<string,Cell>>,assign:Record<string,string|undefined>,extra:Partial<CaseTable>={},stepList=steps):Test{
 const rows=Object.entries(cells).map(([id,c])=>({id,label:id.toUpperCase(),cells:c}))
 return {id:'t',version:1,updated:0,schema:SCHEMA_VERSION,name:'Login',steps:stepList,cases:{
   dataset:{id:'d',name:'Logins',revision:0,columns:cols,rows},
   bindings:{user:{columnId:'c-user'},pass:{columnId:'c-pass'},date:{columnId:'c-date',format:'DD/MM/YYYY'}},
   splits:[{id:'s',name:'Result',paths:[{id:'p-ok',name:'Signed in',stepIds:['ok']},{id:'p-err',name:'Rejected',stepIds:['err','errHint']}]}],
   assignments:Object.fromEntries(Object.entries(assign).flatMap(([row,p])=>p?[[row,{s:p}]]:[])),
   ...extra,
 }}
}
const good={'c-user':{value:'a@b.co'},'c-pass':{value:'admin_password'},'c-date':{value:'Tomorrow'}}

test('substitutes formatted inputs, including relative dates and references without secrets',()=>{
 const p=buildCasePreview(draft({a:good},{a:'p-ok'}),'a','UTC',at)!
 assert.equal(p.canRun,true)
 const by=(id:string)=>p.steps.find(s=>s.stepId===id)!
 assert.equal(by('user').resolvedValue,'a@b.co')
 assert.equal(by('user').boundColumnName,'Email')
 assert.match(by('user').summary,/a@b\.co/)
 assert.equal(by('date').resolvedValue,'11/03/2026')
 assert.equal(by('pass').resolvedValue,'{{admin_password}}')
 assert.ok(!JSON.stringify(p).includes('hunter2'))
 assert.deepEqual(p.steps.map(s=>s.runNumber),[1,2,3,4,5,6,7])
 assert.equal(p.runStepCount,7)
})

test('omitted null input vs empty Fill vs raw invalid input',()=>{
 const p=buildCasePreview(draft({a:{
   'c-user':{value:'',mode:'null'},
   'c-pass':{value:'admin_password'},
   'c-date':{value:'not a date',mode:'raw'},
 }},{a:'p-ok'}),'a','UTC',at)!
 const user=p.steps.find(s=>s.stepId==='user')!
 assert.equal(user.status,'omitted')
 assert.equal(user.note,'Omitted (null) — step skipped')
 assert.equal(user.runNumber,null)
 const date=p.steps.find(s=>s.stepId==='date')!
 assert.equal(date.status,'run')
 assert.equal(date.resolvedValue,'not a date')
 assert.equal(date.note,'Deliberate invalid input')
 assert.equal(p.runStepCount,6)
 assert.deepEqual(p.steps.map(s=>s.runNumber),[1,null,2,3,4,5,6])

 const empty=buildCasePreview(draft({a:{...good,'c-user':{value:'',mode:'empty'}}},{a:'p-ok'}),'a','UTC',at)!
 const fill=empty.steps.find(s=>s.stepId==='user')!
 assert.equal(fill.status,'run')
 assert.equal(fill.resolvedValue,'Clear field')
})

test('invalid or missing values become step errors',()=>{
 const p=buildCasePreview(draft({a:{'c-user':{value:'x'},'c-pass':{value:'secret',mode:'raw'}}},{a:'p-ok'}),'a','UTC',at)!
 assert.equal(p.steps.find(s=>s.stepId==='pass')!.status,'error')
 const date=p.steps.find(s=>s.stepId==='date')!
 assert.equal(date.status,'error')
 assert.match(date.errorMessage!,/Start/)
 assert.equal(p.canRun,false)
})

test('chosen path steps are marked as the expected outcome and off-route steps are hidden',()=>{
 const p=buildCasePreview(draft({a:good},{a:'p-ok'}),'a','UTC',at)!
 const ok=p.steps.find(s=>s.stepId==='ok')!
 assert.equal(ok.isExpectedOutcome,true)
 assert.equal(ok.outcomeLabel,'Signed in')
 assert.equal(p.steps.find(s=>s.stepId==='ready')!.isExpectedOutcome,false)
 assert.ok(!p.steps.some(s=>s.stepId==='err'||s.stepId==='errHint'))
 assert.equal(p.hiddenCount,2)
 assert.deepEqual(p.hiddenPaths,['Rejected'])
 assert.deepEqual(p.expects,[{id:'s',label:'Result',badge:'Signed in',status:'ok',detail:'Check heading “Welcome” is visible'}])

 const r=buildCasePreview(draft({a:good},{a:'p-err'}),'a','UTC',at)!
 assert.deepEqual(r.hiddenPaths,['Signed in'])
 assert.equal(r.hiddenCount,1)
 assert.equal(r.expects[0].detail,'Check alert “Error” shows “Invalid login”; Check text “Try again” is visible')
})

test('an unassigned split is flagged as missing and blocks running',()=>{
 const p=buildCasePreview(draft({a:good,b:good},{a:'p-ok',b:undefined}),'b','UTC',at)!
 assert.equal(p.included,true)
 assert.equal(p.canRun,false)
 assert.deepEqual(p.expects[0],{id:'s',label:'Result',badge:'Required',status:'missing',detail:'Choose an expected outcome for this case.'})
 assert.equal(p.hiddenCount,3)
 assert.deepEqual(p.hiddenPaths,['Signed in','Rejected'])
})

test('excluded cases cannot run and unknown cases have no preview',()=>{
 const d=draft({a:good,b:good},{a:'p-ok',b:'p-ok'},{included:['a']})
 const p=buildCasePreview(d,'b','UTC',at)!
 assert.equal(p.included,false)
 assert.equal(p.canRun,false)
 assert.equal(buildCasePreview(d,'zzz','UTC',at),null)
 assert.equal(buildCasePreview({...d,cases:undefined},'a','UTC',at),null)
})

test('a bound check step is listed in expected results',()=>{
 const withCheck:Step[]=[
   {id:'open',action:'Open',target:'/',value:''},
   {id:'total',action:'Check text',target:{by:'testid',value:'total'},value:''},
 ]
 const d:Test={id:'t',version:1,updated:0,schema:SCHEMA_VERSION,name:'Totals',steps:withCheck,cases:{
   dataset:{id:'d',name:'Totals',revision:0,columns:[{id:'amt',name:'Amount',type:'decimal',precision:2}],
     rows:[{id:'r1',label:'Ten',cells:{amt:{value:'10'}}},{id:'r2',label:'Blank',cells:{}}]},
   bindings:{total:{columnId:'amt'}},splits:[],assignments:{},
 }}
 const p=buildCasePreview(d,'r1','UTC',at)!
 assert.deepEqual(p.expects,[{id:'total',label:'test ID “total”',badge:'10.00',status:'ok',detail:'Bound to column Amount'}])
 assert.equal(p.steps[1].summary,'Check test ID “total” shows “10.00”')
 assert.equal(p.canRun,true)
 const blank=buildCasePreview(d,'r2','UTC',at)!
 assert.equal(blank.expects[0].status,'missing')
 assert.equal(blank.steps[1].status,'error')
})
