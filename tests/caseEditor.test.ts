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
 await button('Save to workspace').click()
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
