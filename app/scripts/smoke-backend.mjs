// 真实后端端到端检查：由 Electron 托管后端（无需手动启动），先 pnpm build。
//   node scripts/smoke-backend.mjs <语音目录> <工作目录> [翻译服务地址] [翻译模型]
// 语音目录需包含 zh_*.wav（虚拟麦克风）与 en_*.wav（文件转写）；工作目录用于截图与临时文件。
// 使用独立的临时用户配置，数据目录为 <工作目录>/data（会下载 Whisper large-v3 turbo，约 1.5 GB）；
// 不会读写用户真实的设置、任务与模型。
import { _electron as electron } from 'playwright-core'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const [speechDir, workDir] = process.argv.slice(2, 4).map((p) => p && resolve(p))
const [translatorUrl, translatorModel] = process.argv.slice(4)
if (!speechDir || !workDir) {
  console.error('usage: node scripts/smoke-backend.mjs <speech-dir> <work-dir> [translator-url] [translator-model]')
  process.exit(2)
}
const shots = join(workDir, 'shots-backend')
mkdirSync(shots, { recursive: true })
const files = readdirSync(speechDir)
const zh = join(speechDir, files.find((f) => /^zh_.*\.wav$/i.test(f)))
const en = join(speechDir, files.find((f) => /^en_.*\.wav$/i.test(f)))
const testData = join(workDir, 'data')
const profile = makeTestProfile({ dataDir: testData })
const MODEL = 'whisper-large-v3-turbo'
const BACKEND = 'http://127.0.0.1:8765'

const health = async () => {
  try {
    return await (await fetch(`${BACKEND}/v1/health`, { signal: AbortSignal.timeout(1500) })).json()
  } catch {
    return null
  }
}
if (await health()) {
  console.error('端口 8765 上已有后端在运行，请先关闭，以便测试托管启动')
  process.exit(2)
}

const app = await electron.launch({
  cwd: resolve(import.meta.dirname, '..'),
  args: ['.', profile.arg, '--lang=zh-CN', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${zh}`]
})
// 文件 / 文件夹选择对话框：按队列依次返回预设路径
await app.evaluate(({ dialog }) => {
  globalThis.__picks = []
  dialog.showOpenDialog = async () => {
    const next = globalThis.__picks.shift()
    return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] }
  }
})
const pick = (path) => app.evaluate((_e, p) => globalThis.__picks.push(p), path)

const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
const check = (cond, msg) => {
  if (!cond) errors.push('CHECK FAILED: ' + msg)
  console.log(cond ? '✓' : '✗', msg)
}
const shot = (name) => win.screenshot({ path: join(shots, `${name}.png`) })
// 在 Node 侧轮询后端数据目录，直到等于期望值
const waitDataDir = async (dir, timeout = 180000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await health())?.dataDir === dir) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}
const waitText = (re, timeout = 60000) =>
  win.waitForFunction((src) => new RegExp(src).test(document.body.innerText), re.source, { timeout })
const nav = (name) => win.getByRole('button', { name }).first().click()
const card = () => win.locator('div.rounded-xl').filter({ hasText: 'Whisper large-v3 turbo' }).first()

await win.waitForLoadState('domcontentloaded')
await win.evaluate(
  ({ url, model }) => {
    // 临时配置中的 localStorage，与用户真实设置无关
    const state = {
      downloadThreads: 16,
      live: { source: 'mic', language: 'auto', modelId: 'auto', translate: !!url, target: 'en', record: false, endpointMs: 600 },
      translation: { engine: 'local', local: { baseUrl: url ?? 'http://127.0.0.1:11434/v1', model: model ?? '' } }
    }
    localStorage.setItem('audioer.settings', JSON.stringify({ state, version: 2 }))
  },
  { url: translatorUrl, model: translatorModel }
)
await win.reload()

// ---------------- 1. 托管后端自动启动 ----------------
let t0 = Date.now()
// 先等后端健康检查通过（首次可能需要 uv 同步依赖），再等界面完成连接
while (!(await health()) && Date.now() - t0 < 600000) await new Promise((r) => setTimeout(r, 1000))
await win.waitForFunction(() => !/后端启动中|后端出错|已停止/.test(document.querySelector('header')?.innerText ?? ''), null, {
  timeout: 600000
})
const h = await health()
check(!!h && h.instance, `后端由应用自动启动（${((Date.now() - t0) / 1000).toFixed(1)}s，数据目录 ${h?.dataDir}）`)
check(h?.dataDir === testData, '后端使用配置中的测试数据目录')

// ---------------- 2. 多线程下载 ----------------
await nav('模型')
await card().getByRole('button', { name: '下载', exact: true }).click()
t0 = Date.now()
await win.waitForTimeout(6000)
await shot('d1-downloading')
const speedText = (await card().innerText()).match(/[\d.]+ MB\/s/)?.[0]
await card().getByText('已安装').waitFor({ timeout: 900000 })
const secs = (Date.now() - t0) / 1000
check(true, `多线程下载完成：1547 MB 用时 ${secs.toFixed(0)}s，平均 ${(1547 / secs).toFixed(1)} MB/s（下载中显示 ${speedText ?? '—'}）`)
const modelDir = join(testData, 'models', MODEL)
check(existsSync(join(modelDir, 'model.bin')) && !readdirSync(modelDir).some((f) => f.endsWith('.part')), '模型文件完整，无残留分段文件')

// ---------------- 3. 文件转写（验证下载的模型可用） ----------------
const transcribeEn = async (label) => {
  await pick(en)
  await win.keyboard.press('Control+o')
  await win.getByRole('button', { name: '开始转写' }).click()
  await waitText(/Hello everyone/i, 180000)
  check(true, `${label}：英文文件转写成功`)
}
await transcribeEn('下载的模型')
await shot('d2-file')

// ---------------- 4. 实时转写 + 翻译 ----------------
await nav('实时')
await win.locator('button.rounded-full.size-14').click()
await waitText(/正在转写/)
await win.waitForTimeout(16000)
const lines = await win.locator('p.text-\\[17px\\]').allInnerTexts()
console.log('  定稿：', lines.join(' | '))
check(lines.some((l) => /大家好|欢迎|项目|回顾/.test(l)), '实时转写识别出中文')
await win.locator('button.rounded-full.size-14').click()
// 停止会等待剩余的定稿与翻译（本地大模型冷启动时译文可能晚于原文十几秒）
await waitText(/未开始/, 90000)
await shot('d3-live')
if (translatorUrl) {
  const tr = (await win.locator('p.text-primary').allInnerTexts()).filter((t) => /[A-Za-z]{3,}/.test(t))
  console.log('  译文：', tr.join(' | '))
  check(tr.length > 0, '实时翻译返回英文')
}

// ---------------- 5. 手动下载：从其他文件夹导入 ----------------
const external = join(workDir, 'external-turbo')
rmSync(external, { recursive: true, force: true })
cpSync(modelDir, external, { recursive: true, filter: (src) => !/\.audioer-/.test(src) })
await nav('模型')
await card().getByRole('button', { name: '删除' }).click()
await card().getByRole('button', { name: '手动下载' }).waitFor()
check(!existsSync(join(modelDir, 'model.bin')), '删除已下载的模型')
await card().getByRole('button', { name: '手动下载' }).click()
await win.getByRole('dialog').getByText('必需文件').waitFor()
await shot('d4-manual')
await pick(external)
await win.getByRole('button', { name: '从其他文件夹导入…' }).click()
await card().getByText('已安装').waitFor({ timeout: 15000 })
check(true, '从其他文件夹导入后模型可用（只登记路径）')
await transcribeEn('导入的模型')

// ---------------- 6. 更改数据目录 / 再改回 ----------------
// 注意：不测试“恢复默认”——默认数据目录就是用户真实的 data/，测试不能切换过去
const altDir = join(workDir, 'alt-data')
rmSync(altDir, { recursive: true, force: true })
await nav('设置')
await pick(altDir)
await win.getByRole('button', { name: '更改…' }).click()
check(await waitDataDir(altDir), '更改数据目录后后端自动重启并使用新目录')
await nav('模型')
await card().getByRole('button', { name: '下载', exact: true }).waitFor({ timeout: 30000 })
check(true, '新数据目录中模型为未安装')
await nav('设置')
await shot('d5-settings')
await pick(testData)
await win.getByRole('button', { name: '更改…' }).click()
check(await waitDataDir(testData), '改回原数据目录后模型仍在')
await nav('模型')
await card().getByText('已安装').waitFor({ timeout: 30000 })

// 删除导入的模型时不能删掉用户自己的文件
await card().getByRole('button', { name: '删除' }).click()
await card().getByRole('button', { name: '手动下载' }).waitFor()
check(existsSync(join(external, 'model.bin')), '删除导入的模型不会删除用户目录中的文件')

// ---------------- 7. 退出时结束后端 ----------------
await app.close()
await new Promise((r) => setTimeout(r, 2000))
check(!(await health()), '关闭应用后后端进程已结束')
profile.cleanup()

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('OK')
