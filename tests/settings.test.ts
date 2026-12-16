import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'

test('Settings splits into Project and System tabs, and System shows the app version', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-settings-'))
  const server = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await server.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(server.origin)
  // The sidebar no longer has a footer.
  assert.equal(await page.getByText('Local workspace').count(), 0)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  const project = page.getByRole('tab', { name: 'Project' })
  const system = page.getByRole('tab', { name: 'System' })
  const panel = page.getByRole('tabpanel')
  assert.equal(await project.getAttribute('aria-selected'), 'true')
  await panel.getByRole('heading', { name: 'Project' }).waitFor()
  await panel.getByText('Active environment').waitFor()
  assert.equal(await panel.getByRole('heading', { name: 'Appearance' }).count(), 0)

  // Arrow keys move between tabs; only the selected tab is in the Tab order.
  await project.focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await system.getAttribute('aria-selected'), 'true')
  assert.equal(await system.evaluate((e) => e === document.activeElement), true)
  assert.equal(await project.getAttribute('tabindex'), '-1')
  await panel.getByRole('heading', { name: 'Appearance' }).waitFor()
  await panel.getByRole('group', { name: 'Parallel runs' }).waitFor()
  assert.equal(await panel.getByText('Active environment').count(), 0)

  // A plain browser shows the version without an update button.
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  await panel.getByText('Version ' + version, { exact: true }).waitFor()
  await panel.getByText('Updates come with the desktop app').waitFor()
  assert.equal(await panel.getByRole('button', { name: 'Check for updates' }).count(), 0)

  await page.keyboard.press('Home')
  assert.equal(await project.getAttribute('aria-selected'), 'true')
})
