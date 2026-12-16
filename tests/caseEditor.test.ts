import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {start} from '../server/index.ts'
import {SCHEMA_VERSION} from '../src/definition.ts'

test('author a dataset, bind a step, assign positive and negative paths, then inspect a case group',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mellow-dataset-editor-'))
 const {app,origin}=await start(0,dir,{headless:true})
 const browser=await chromium.launch()
 t.after(async()=>{await browser.close();await app.close();rmSync(dir,{recursive:true,force:true})})
 const page=await browser.newPage({viewport:{width:1280,height:900}})
 page.setDefaultTimeout(7500)
 const errors:string[]=[]
 page.on('pageerror',e=>errors.push(e.message))
 const response=await fetch(origin+'/api/tests',{method:'POST',headers:{'x-mellow':'1','content-type':'application/json'},body:JSON.stringify({
   schema:SCHEMA_VERSION,name:'Search results by query',steps:[
    {id:'open',action:'Open',target:'.',value:''},
    {id:'fill',action:'Fill',target:{by:'label',value:'Search products'},value:'Notebook'},
    {id:'click',action:'Click',target:{by:'role',role:'button',value:'Search'},value:''},
    {id:'ready',action:'Check visible',target:{by:'label',value:'Search products'},value:''},
    {id:'result',action:'Check visible',target:{by:'role',role:'heading',value:'Linen notebook'},value:''}
   ]})})
 assert.equal(response.status,200)
 await page.goto(origin)
 const button=(name:string)=>page.getByRole('button',{name,exact:true})
 await page.getByText('Search results by query').click()
 await button('Run for each').click()
 await page.getByLabel('Dataset name').fill('Queries')
 await button('Paste cases').click()
 await page.locator('dialog textarea').fill('Matches\tlinen\nNo results\tpencil')
 await button('Add 2 cases').click()
 await page.getByRole('button',{name:'List'}).click()
 await page.getByRole('menuitem',{name:'Save to workspace'}).click()
 await page.getByText('Pinned v1').waitFor()
 await button('Flow').click()
 await page.getByLabel('Bind input for step 2').selectOption({label:'Input'})
 await button('Visible / Absent').last().click()
 await button('Cases · 2').click()
 await page.getByLabel('Bulk path').selectOption({label:'Absent'})
 await button('Set all (2)').click()
 await page.getByLabel(/Matches .*expected path/).selectOption({label:'Visible'})
 assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
 await button('Run all included (2)').click()
 await page.locator('.case-group summary').filter({hasText:'2 passed'}).waitFor({timeout:20000})
 await page.locator('.case-group .tr').filter({hasText:'Matches'}).click()
 await page.getByLabel('Case report').selectOption({index:1})
 await page.locator('.reportTitle').getByText(/No results/).waitFor()
 await button('Rerun original').click()
 await page.getByText(/· Rerun/).first().waitFor()
 assert.deepEqual(errors,[])
})

test('streamlined single-screen case editing: connect, expect, fix, preview, cell modes, and trace a route',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mellow-case-ux-'))
 const {app,origin}=await start(0,dir,{headless:true})
 const browser=await chromium.launch()
 t.after(async()=>{await browser.close();await app.close();rmSync(dir,{recursive:true,force:true})})
 const page=await browser.newPage({viewport:{width:1280,height:900}})
 page.setDefaultTimeout(7500)
 const errors:string[]=[]
 page.on('pageerror',e=>errors.push(e.message))
 const response=await fetch(origin+'/api/tests',{method:'POST',headers:{'x-mellow':'1','content-type':'application/json'},body:JSON.stringify({
   schema:SCHEMA_VERSION,name:'Search single screen',steps:[
    {id:'open',action:'Open',target:'.',value:''},
    {id:'fill',action:'Fill',target:{by:'label',value:'Search products'},value:'Notebook'},
    {id:'click',action:'Click',target:{by:'role',role:'button',value:'Search'},value:''},
    {id:'ready',action:'Check visible',target:{by:'label',value:'Search products'},value:''},
    {id:'result',action:'Check visible',target:{by:'role',role:'heading',value:'Linen notebook'},value:''}
   ]})})
 assert.equal(response.status,200)
 const button=(name:string)=>page.getByRole('button',{name,exact:true})
 const noOverflow=()=>page.evaluate(()=>document.body.scrollWidth<=innerWidth)
 await page.goto(origin)
 await page.getByText('Search single screen').click()
 await button('Run for each').click()

 // Guided empty state
 const empty=page.locator('.cg-start')
 await empty.getByText('Add the cases this test should run').waitFor()
 await empty.getByRole('button',{name:'Add first case'}).waitFor()
 await empty.getByRole('button',{name:'Paste cases'}).click()
 await page.locator('dialog textarea').fill('Matches\tlinen\nNo results\tpencil')
 await button('Add 2 cases').click()
 await empty.waitFor({state:'detached'})
 await page.getByRole('note',{name:'Tips'}).getByText(/No columns are connected/).waitFor()

 // Connect the Input column to step 2 from the table header
 const connect=page.getByLabel('Connect Input to step')
 const step2=await connect.locator('option',{hasText:/^Step 2 ·/}).getAttribute('value')
 await connect.selectOption(step2!)
 await page.locator('.cg-bind').filter({hasText:'→ Step 2'}).waitFor()
 await page.locator('.case-chip-bind',{hasText:'Input: Input'}).waitFor()
 await page.getByRole('note',{name:'Tips'}).waitFor({state:'detached'})

 // Expected outcome straight from the Cases toolbar
 await button('Expect outcome').click()
 await page.getByRole('menuitem',{name:/^Visible \/ Absent · .*Linen notebook/}).click()
 await page.getByRole('menu',{name:'Expect outcome'}).waitFor({state:'detached'})

 // Readiness banner blocks the run and its fix filters to the unassigned cases
 const banner=page.getByRole('status',{name:'Before you run'})
 await banner.getByText('2 included cases need an expected outcome for Linen notebook (Matches, No results).').waitFor()
 assert.equal(await button('Run all included (2)').isDisabled(),true)
 await banner.getByRole('button',{name:'Fix Matches'}).click()
 await page.getByText('Showing 2 of 2 cases').waitFor()
 await page.locator('tr[aria-current="true"]').getByLabel('Case label 1').waitFor()

 // Live preview follows the active case
 const preview=page.locator('.case-preview')
 await page.getByLabel(/Matches .*expected path/).selectOption({label:'Visible'})
 await preview.getByRole('heading',{name:'Matches'}).waitFor()
 await preview.locator('.cp-expect',{hasText:'Linen notebook'}).locator('.cp-pill',{hasText:'Visible'}).waitFor()
 await preview.locator('.cp-value',{hasText:/^linen$/}).waitFor()
 await preview.getByText(/^1 off-route step hidden \(Absent\)$/).waitFor()
 await banner.getByText(/1 included case needs an expected outcome.*\(No results\)/).waitFor()

 await page.getByLabel('Case label 2').click()
 await preview.getByRole('heading',{name:'No results'}).waitFor()
 await preview.locator('.cp-expect.cp-missing').getByText('Required').waitFor()
 await page.getByLabel(/No results .*expected path/).selectOption({label:'Absent'})
 await preview.locator('.cp-pill',{hasText:'Absent'}).waitFor()
 await preview.locator('.cp-value',{hasText:/^pencil$/}).waitFor()
 await preview.getByText(/^1 off-route step hidden \(Visible\)$/).waitFor()
 await banner.waitFor({state:'detached'})
 assert.equal(await button('Run all included (2)').isEnabled(),true)

 // Progressive cell input mode
 const mode=page.getByLabel('No results · Input input mode')
 await mode.click()
 await mode.selectOption({label:'Null · skip'})
 await page.locator('select.cg-mode.chosen[aria-label="No results · Input input mode"]').waitFor()
 assert.equal(await page.getByRole('textbox',{name:'No results · Input',exact:true}).count(),0)
 await preview.locator('.cp-note',{hasText:'Omitted (null)'}).waitFor()
 await mode.selectOption({label:'Value'})
 await page.getByRole('button',{name:'No results · Input input mode'}).waitFor()
 assert.equal(await page.getByRole('textbox',{name:'No results · Input',exact:true}).inputValue(),'')
 await page.getByRole('textbox',{name:'No results · Input',exact:true}).fill('pencil')
 await preview.locator('.cp-value',{hasText:/^pencil$/}).waitFor()
 assert.equal(await noOverflow(),true)

 // Trace a case route in Flow
 await button('Flow').click()
 const chip=page.getByRole('group',{name:'Cases for Visible'}).getByRole('button',{name:'Matches'})
 assert.equal(await chip.getAttribute('aria-pressed'),'false')
 await chip.click()
 assert.equal(await chip.getAttribute('aria-pressed'),'true')
 assert.equal(await noOverflow(),true)

 await page.setViewportSize({width:760,height:900})
 assert.equal(await noOverflow(),true)
 await button('Cases · 2').click()
 await preview.getByRole('heading',{name:'Matches'}).waitFor()
 assert.equal(await noOverflow(),true)
 assert.deepEqual(errors,[])
})
