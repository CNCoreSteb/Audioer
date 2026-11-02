// 连接真实后端的端到端检查（先 pnpm build，并启动后端：cd backend && uv run audioer-backend）。
//   node scripts/smoke-backend.mjs <语音目录> <截图目录> [翻译服务地址] [翻译模型]
// 语音目录需包含 zh_*.wav（作为虚拟麦克风输入）与 en_*.wav（文件转写）。
// 翻译服务为任意 OpenAI 兼容接口（如 LM Studio http://127.0.0.1:1234/v1）；不传则不测翻译。
import { _electron as electron } from 'playwright-core'
import { readdirSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [speechDir, outDir] = process.argv.slice(2, 4).map((p) => p && resolve(p))
const [translatorUrl, translatorModel] = process.argv.slice(4)
if (!speechDir || !outDir) {
  console.error('usage: node scripts/smoke-backend.mjs <speech-dir> <screenshot-dir> [translator-url] [translator-model]')
  process.exit(2)
}
mkdirSync(outDir, { recursive: true })
const files = readdirSync(speechDir)
const zh = join(speechDir, files.find((f) => /^zh_.*\.wav$/i.test(f)))
const en = join(speechDir, files.find((f) => /^en_.*\.wav$/i.test(f)))

const app = await electron.launch({
  cwd: resolve(import.meta.dirname, '..'),
  args: ['.', '--lang=zh-CN', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${zh}`]
})
await app.evaluate(({ dialog }, path) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
}, en)

const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
const check = (cond, msg) => {
  if (!cond) errors.push('CHECK FAILED: ' + msg)
  console.log(cond ? '✓' : '✗', msg)
}
const shot = (name) => win.screenshot({ path: join(outDir, `${name}.png`) })

// 预置设置：麦克风输入、自动语言、译为英文、本地翻译服务
await win.waitForLoadState('domcontentloaded')
await win.evaluate(
  ({ url, model }) => {
    localStorage.clear()
    const state = {
      live: { source: 'mic', language: 'auto', modelId: 'auto', translate: !!url, target: 'en', record: true, endpointMs: 600 },
      translation: { engine: 'local', local: { baseUrl: url ?? 'http://127.0.0.1:11434/v1', model: model ?? '' } }
    }
    localStorage.setItem('audioer.settings', JSON.stringify({ state, version: 2 }))
  },
  { url: translatorUrl, model: translatorModel }
)
await win.reload()
await win.waitForSelector('text=Audioer')
check((await win.getByText('演示模式').count()) === 0, '已连接真实后端（无“演示模式”标记）')

// ---------------- 实时 ----------------
const record = win.locator('button.rounded-full.size-14')
await record.click()
await win.waitForFunction(() => document.body.innerText.includes('正在转写'), null, { timeout: 60000 })
await win.waitForTimeout(22000)
await shot('b1-live')
const lines = await win.locator('p.text-\\[17px\\]').allInnerTexts()
console.log('  定稿：', lines.join(' | '))
check(lines.some((l) => /大家好|欢迎|项目/.test(l)), '实时转写识别出中文内容')
if (translatorUrl) {
  const tr = await win.locator('p.text-primary').allInnerTexts()
  console.log('  译文：', tr.join(' | '))
  check(tr.some((t) => /[A-Za-z]{3,}/.test(t)), '实时翻译返回英文')
}
await record.click()
await win.getByRole('button', { name: '保存为任务' }).click({ timeout: 30000 })
await win.waitForTimeout(1500)
await shot('b2-live-saved')
check((await win.locator('aside [role="button"]').filter({ hasText: 'live-' }).count()) >= 1, '实时会话保存为任务')

// ---------------- 文件 ----------------
await win.keyboard.press('Control+o')
await win.waitForSelector('[role="dialog"]')
await win.getByRole('button', { name: '开始转写' }).click()
await win.waitForFunction(() => /Hello everyone/i.test(document.body.innerText), null, { timeout: 120000 })
await win.waitForTimeout(1000)
await shot('b3-file-done')
check(true, '文件转写完成（en_interview）')

await win.getByRole('button', { name: '设置' }).first().click()
await win.getByText('已连接').scrollIntoViewIfNeeded()
await shot('b4-settings')

await app.close()
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('OK')
