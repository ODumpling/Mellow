import {test} from 'node:test'
import assert from 'node:assert/strict'
import {getCaseReadiness} from '../src/caseReadiness.ts'
import type {CaseTable,Cell,Column} from '../src/caseTypes.ts'
import {SCHEMA_VERSION,type Step,type Test} from '../src/definition.ts'

const baseSteps:Step[]=[
 {id:'open',action:'Open',target:'/search',value:''},
 {id:'fill',action:'Fill',target:{by:'label',value:'Search'},value:''},
 {id:'ready',action:'Check visible',target:{by:'label',value:'Search'},value:''},
 {id:'hit',action:'Check visible',target:{by:'role',role:'heading',value:'Result'},value:''},
 {id:'miss',action:'Check text',target:{by:'role',role:'status',value:'Empty'},value:'No results'},
]
const text:Column={id:'c-q',name:'Query',type:'text'}
const split={id:'s',name:'Outcome',paths:[{id:'p-hit',name:'Found',stepIds:['hit']},{id:'p-miss',name:'Missing',stepIds:['miss']}]}

function make(rows:string[],table:Partial<CaseTable>={},steps=baseSteps,columns=[text]):Test{
 return {id:'t',version:1,updated:0,schema:SCHEMA_VERSION,name:'Search',steps,cases:{
   dataset:{id:'d',name:'Queries',revision:0,columns,
     rows:rows.map(id=>({id,label:id.toUpperCase(),cells:{[columns[0]?.id??'x']:{value:'q'} as Cell}}))},
   bindings:{},splits:[],assignments:{},...table,
 }}
}
const ids=(r:{blocking:{id:string}[]})=>r.blocking.map(b=>b.id)

test('a test without cases has nothing to report',()=>{
 const {cases:_,...plain}=make(['a'])
 assert.deepEqual(getCaseReadiness(plain as Test,'UTC'),{blocking:[],tips:[]})
})

test('empty rows block the run once, without a duplicate expand error',()=>{
 const r=getCaseReadiness(make([]),'UTC')
 assert.deepEqual(ids(r),['empty'])
 assert.equal(r.blocking[0].message,'Add at least one case to run this test.')
 assert.deepEqual(r.blocking[0].target,{view:'cases'})
 assert.deepEqual(r.tips,[])
})

test('no columns counts as empty',()=>{
 const r=getCaseReadiness(make(['a'],{},baseSteps,[]),'UTC')
 assert.deepEqual(ids(r),['empty'])
})

test('no included cases blocks the run',()=>{
 const r=getCaseReadiness(make(['a','b'],{included:[]}),'UTC')
 assert.deepEqual(ids(r),['none-included'])
 assert.equal(r.blocking[0].message,'Include at least one case in the run.')
})

test('one unassigned case uses singular wording and targets that case',()=>{
 const r=getCaseReadiness(make(['a','b'],{splits:[split],assignments:{a:{s:'p-hit'}}}),'UTC')
 assert.deepEqual(ids(r),['outcome:s'])
 const [issue]=r.blocking
 assert.equal(issue.message,'1 included case needs an expected outcome for Outcome (B).')
 assert.equal(issue.actionLabel,'Fix B')
 assert.deepEqual(issue.target,{view:'cases',caseId:'b',filterIds:['b']})
})

test('many unassigned cases use plural wording and truncate names after three',()=>{
 const rows=['a','b','c','d','e']
 const r=getCaseReadiness(make(rows,{splits:[split],assignments:{}}),'UTC')
 assert.deepEqual(ids(r),['outcome:s'])
 const [issue]=r.blocking
 assert.equal(issue.message,'5 included cases need an expected outcome for Outcome (A, B, C +2 more).')
 assert.equal(issue.actionLabel,'Fix A')
 assert.deepEqual(issue.target,{view:'cases',caseId:'a',filterIds:rows})
})

test('unassigned outcomes are grouped per split and ignore excluded cases',()=>{
 const second={id:'s2',name:'Ready',paths:[{id:'q1',name:'Yes',stepIds:['ready']},{id:'q2',name:'No',stepIds:['miss2']}]}
 const steps=[...baseSteps,{id:'miss2',action:'Check text',target:{by:'text',value:'x'},value:'y'} as Step]
 const r=getCaseReadiness(make(['a','b','c'],{included:['a','b'],splits:[split,second],assignments:{a:{s:'p-hit'}}},steps),'UTC')
 assert.deepEqual(ids(r),['outcome:s','outcome:s2'])
 assert.match(r.blocking[0].message,/^1 included case needs .* Outcome \(B\)\.$/)
 assert.match(r.blocking[1].message,/^2 included cases need .* Ready \(A, B\)\.$/)
 assert.deepEqual(r.blocking[1].target?.filterIds,['a','b'])
})

test('a path without an enabled check blocks and targets Flow, reported once',()=>{
 const steps=baseSteps.map(s=>s.id==='miss'?{...s,disabled:true as const}:s)
 const r=getCaseReadiness(make(['a'],{splits:[split],assignments:{a:{s:'p-hit'}}},steps),'UTC')
 assert.deepEqual(ids(r),['check:p-miss'])
 assert.equal(r.blocking[0].message,'Add an enabled check to Missing.')
 assert.equal(r.blocking[0].actionLabel,'Open Flow')
 assert.deepEqual(r.blocking[0].target,{view:'flow'})
})

test('a path with no steps also needs a check',()=>{
 const empty={...split,paths:[split.paths[0],{id:'p-x',name:'Nothing',stepIds:[]}]}
 const r=getCaseReadiness(make(['a'],{splits:[empty],assignments:{a:{s:'p-hit'}}}),'UTC')
 assert.deepEqual(ids(r),['check:p-x'])
})

test('rows without bindings or splits get a non-blocking tip',()=>{
 const r=getCaseReadiness(make(['a']),'UTC')
 assert.deepEqual(r.blocking,[])
 assert.equal(r.tips.length,1)
 assert.equal(r.tips[0].id,'unbound')
 assert.equal(r.tips[0].actionLabel,'Open Flow')
 assert.deepEqual(r.tips[0].target,{view:'flow'})
})

test('a binding alone suppresses the tip',()=>{
 const r=getCaseReadiness(make(['a'],{bindings:{fill:{columnId:'c-q'}}}),'UTC')
 assert.deepEqual(r,{blocking:[],tips:[]})
})

test('an invalid cell value surfaces the expand error on the cases view',()=>{
 const count:Column={id:'c-n',name:'Count',type:'integer'}
 const d=make(['a'],{bindings:{fill:{columnId:'c-n'}}},baseSteps,[count])
 d.cases!.dataset.rows[0].cells['c-n']={value:'abc'}
 const r=getCaseReadiness(d,'UTC')
 assert.deepEqual(ids(r),['expand'])
 const [issue]=r.blocking
 assert.match(issue.message,/^A — Count — .+[.!?]$/)
 assert.equal(issue.actionLabel,'Open cases')
 assert.deepEqual(issue.target,{view:'cases'})
})

test('a missing shared readiness check surfaces once, targeting Flow',()=>{
 const steps:Step[]=[
  {id:'open',action:'Open',target:'/search',value:''},
  {id:'hit',action:'Check visible',target:{by:'role',role:'heading',value:'Result'},value:''},
  {id:'gone',action:'Check count',target:{by:'role',role:'heading',value:'Result'},value:'0'},
 ]
 const vis={id:'s',name:'Result',paths:[{id:'v',name:'Visible',stepIds:['hit']},{id:'x',name:'Absent',stepIds:['gone']}]}
 const r=getCaseReadiness(make(['a'],{splits:[vis],assignments:{a:{s:'v'}}},steps),'UTC')
 assert.deepEqual(ids(r),['expand'])
 assert.equal(r.blocking[0].message,'Add an enabled shared readiness check before Result to confirm the page has loaded.')
 assert.equal(r.blocking[0].actionLabel,'Open Flow')
 assert.deepEqual(r.blocking[0].target,{view:'flow'})
})

test('a valid test is ready with no tips',()=>{
 const r=getCaseReadiness(make(['a','b'],{bindings:{fill:{columnId:'c-q'}},splits:[split],assignments:{a:{s:'p-hit'},b:{s:'p-miss'}}}),'UTC')
 assert.deepEqual(r,{blocking:[],tips:[]})
})
