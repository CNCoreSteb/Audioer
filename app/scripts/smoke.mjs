// End-to-end smoke run of the built Electron app (run `pnpm build` first).
//   node scripts/smoke.mjs <media-dir> <screenshot-dir>
// - Live: feeds the first .wav in <media-dir> as a fake microphone, checks partial/final/translation,
//   opens the floating subtitle window, saves the session as a task.
// - Files: stubs the native open dialog with every media file in <media-dir> and walks the editor.
// Saves screenshots; exits non-zero on renderer errors or failed checks.
import { _electron as electron } from 'playwright-core'
import { readdirSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const [mediaDir, outDir] = process.argv.slice(2).map((p) => resolve(p))
if (!mediaDir || !outDir) {
  console.error('usage: node scripts/smoke.mjs <media-dir> <screenshot-dir>')
  process.exit(2)
}
mkdirSync(outDir, { recursive: true })
const files = readdirSync(mediaDir).map((f) => join(mediaDir, f))
const wav = files.find((f) => f.toLowerCase().endsWith('.wav'))

// 独立的临时用户配置与数据目录：不读写用户真实的设置、任务与录音
const profile = makeTestProfile({ dataDir: join(outDir, 'data') })
const app = await electron.launch({
  cwd: resolve(import.meta.dirname, '..'),
  // 界面测试使用演示数据，不启动真实后端
  env: { ...process.env, AUDIOER_DEMO: '1' },
  args: [
    '.',
    profile.arg,
    '--lang=zh-CN',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    ...(wav ? [`--use-file-for-fake-audio-capture=${wav}`] : [])
  ]
})
await app.evaluate(({ dialog }, paths) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
}, files)

const win = await app.firstWindow()
const errors = []
const watch = (page) => {
  page.on('pageerror', (e) => errors.push(String(e)))
  // 演示模式下启动时探测后端必然连接失败，Chromium 会把它记为控制台错误，忽略之
  page.on('console', (m) => m.type() === 'error' && !/ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(m.text()))
}
watch(win)
await win.waitForLoadState('domcontentloaded')
// 临时配置本身就是全新的，无需清空 localStorage
await win.waitForSelector('text=Audioer')

const shot = async (name, page = win) => {
  await page.screenshot({ path: join(outDir, `${name}.png`) })
  console.log('screenshot', name)
}
const check = (cond, msg) => {
  if (!cond) {
    errors.push('CHECK FAILED: ' + msg)
    console.error('✗', msg)
  } else console.log('✓', msg)
}

// ---------------- Live ----------------
await shot('01-live-idle')

// System audio (WASAPI loopback) must at least start without errors
await win.getByRole('button', { name: '系统声音' }).click()
await win.locator('button.rounded-full.size-14').click()
await win.waitForFunction(() => document.body.innerText.includes('正在转写'), null, { timeout: 10000 }).catch(() => {})
check(await win.getByText('正在转写').isVisible(), 'system audio capture starts')
await win.locator('button.rounded-full.size-14').click()
await win.waitForFunction(() => document.body.innerText.includes('未开始'), null, { timeout: 10000 })

// Fake microphone fed from the WAV file
await win.getByRole('button', { name: '麦克风' }).click()
await win.locator('[role="combobox"]').filter({ hasText: '自动检测' }).click()
await win.getByRole('option', { name: '日本語' }).click()
await win.getByRole('button', { name: '悬浮字幕' }).click()
const overlay = await app.waitForEvent('window', { timeout: 10000 })
watch(overlay)
await win.locator('button.rounded-full.size-14').click()
await win.waitForTimeout(9000)
await shot('02-live-running')
const finals = await win.locator('p.text-\\[17px\\]').count()
check(finals >= 1, `live produced final lines (${finals})`)
check(await win.locator('p.text-primary').filter({ hasText: /[一-鿿]/ }).count() >= 1, 'live translation arrived (ja → zh)')
await overlay.waitForTimeout(300)
await shot('03-overlay', overlay)
check((await overlay.locator('p').allInnerTexts()).some((t) => t.trim().length > 0), 'overlay shows subtitles')

await win.locator('button.rounded-full.size-14').click()
await win.getByRole('button', { name: '保存为任务' }).click()
await win.waitForTimeout(1500)
await shot('04-live-saved-editor')
check(await win.locator('aside [role="button"]').filter({ hasText: 'live-' }).count() === 1, 'live session saved as task')
check(await win.locator('p.text-primary\\/90').count() >= 1, 'editor shows translations')
// Close the overlay from its own ✕ button; the main window's toggle must follow
await overlay.locator('button[title="关闭"]').click()
await win.getByRole('button', { name: '实时' }).first().click()
await win.waitForTimeout(500)
check(!(await win.getByRole('button', { name: '悬浮字幕' }).getAttribute('class')).includes('bg-primary'), 'overlay toggle reflects closed overlay')
check((await win.locator('p.text-\\[17px\\]').count()) === 0, 'live view cleared after saving')

// ---------------- Files ----------------
await win.keyboard.press('Control+o')
await win.waitForSelector('[role="dialog"]')
await win.waitForTimeout(300)
await shot('05-new-task-dialog')
await win.getByRole('button', { name: /开始转写|Start/ }).click()
await win.waitForTimeout(2500)
await shot('06-transcribing')
await win.waitForFunction(() => /3\/3 已完成/.test(document.body.innerText), null, { timeout: 60000 })
await win.locator('aside [role="button"]').filter({ hasText: 'interview_en' }).click()
await win.waitForTimeout(800)
await win.keyboard.press('Space')
await win.waitForTimeout(2500)
await shot('07-playing')
await win.keyboard.press('Space')

await win.locator('p.cursor-text').nth(2).click()
await win.waitForTimeout(200)
await shot('08-editing')
await win.keyboard.press('Escape')

await win.getByRole('button', { name: '模型' }).first().click()
await win.waitForTimeout(300)
await shot('09-models')

await win.getByRole('button', { name: '设置' }).first().click()
await win.getByRole('button', { name: '深色' }).click()
await win.waitForTimeout(300)
await shot('10-settings-dark')

await win.getByRole('button', { name: '实时' }).first().click()
await win.waitForTimeout(300)
await shot('11-live-dark')

await app.close()
profile.cleanup()
if (errors.length) {
  console.error('Errors:\n' + errors.join('\n'))
  process.exit(1)
}
console.log('OK')
