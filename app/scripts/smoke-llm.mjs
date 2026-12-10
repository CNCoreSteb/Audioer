// 内置翻译模型端到端检查：由 Electron 托管真实后端，走完“安装推理程序 → 导入 GGUF → 加载 → 翻译任务（含术语表）
// → 开放给其他程序 → 移除模型 → 退出时结束 llama-server”。先 pnpm build。
//   node scripts/smoke-llm.mjs <gguf 文件> <工作目录> [--llama-zip <llama.cpp 官方安装包 zip> | --llama-dir <预装目录>]
// - 传 --llama-zip 时在本机提供该安装包（后端经 AUDIOER_LLAMA_CPP_URL 下载，仍校验 SHA-256），否则从 GitHub 下载
// - 传 --llama-dir 时模拟预装在 exe 旁的 llama.cpp/（AUDIOER_LLAMA_CPP_DIR，可用 python -m audioer_backend.llm install <目录> 生成）：
//   检查显示为“已随应用预装”、不能卸载，跳过安装步骤
// - 使用独立的临时用户配置，数据目录为 <工作目录>/data-llm（结束时删除），后端端口 8771；GGUF 只登记路径，不会被修改或删除
// - 不会读写用户真实的设置、任务与模型
import { _electron as electron } from 'playwright-core'
import { execSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const args = process.argv.slice(2)
const zipAt = args.indexOf('--llama-zip')
const llamaZip = zipAt >= 0 ? resolve(args.splice(zipAt, 2)[1]) : null
const dirAt = args.indexOf('--llama-dir')
const llamaDir = dirAt >= 0 ? resolve(args.splice(dirAt, 2)[1]) : null
const [gguf, workDir] = args.map((p) => p && resolve(p))
if (!gguf || !workDir || !existsSync(gguf)) {
  console.error('usage: node scripts/smoke-llm.mjs <gguf-file> <work-dir> [--llama-zip <zip> | --llama-dir <dir>]')
  process.exit(2)
}
const PORT = 8771
const EXPOSE_PORT = 18767
const BACKEND = `http://127.0.0.1:${PORT}`
const shots = join(workDir, 'shots-llm')
const testData = join(workDir, 'data-llm')
mkdirSync(shots, { recursive: true })
rmSync(testData, { recursive: true, force: true })
const profile = makeTestProfile({ dataDir: testData, port: PORT })

const health = async () => {
  try {
    return await (await fetch(`${BACKEND}/v1/health`, { signal: AbortSignal.timeout(1500) })).json()
  } catch {
    return null
  }
}
if (await health()) {
  console.error(`端口 ${PORT} 上已有后端在运行，请先关闭`)
  process.exit(2)
}
// 当前运行中的 llama-server 进程数（用户自己可能也在用），退出后不应多出来
const llamaProcs = () => {
  try {
    return (execSync('tasklist /FI "IMAGENAME eq llama-server.exe" /NH', { encoding: 'utf8' }).match(/llama-server\.exe/g) ?? []).length
  } catch {
    return 0
  }
}
const procsBefore = llamaProcs()

// 本机提供 llama.cpp 安装包（只监听回环地址）
let zipServer = null
const env = { ...process.env }
if (llamaZip) {
  zipServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': statSync(llamaZip).size })
    createReadStream(llamaZip).pipe(res)
  })
  await new Promise((r) => zipServer.listen(0, '127.0.0.1', r))
  env.AUDIOER_LLAMA_CPP_URL = `http://127.0.0.1:${zipServer.address().port}/${basename(llamaZip)}`
}
if (llamaDir) env.AUDIOER_LLAMA_CPP_DIR = llamaDir
else delete env.AUDIOER_LLAMA_CPP_DIR // 测试安装流程，不用环境中可能存在的预装目录

const app = await electron.launch({ cwd: resolve(import.meta.dirname, '..'), env, args: ['.', profile.arg, '--lang=zh-CN'] })
await app.evaluate(({ dialog }, path) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
}, gguf)

const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
const check = (cond, msg) => {
  if (!cond) errors.push('CHECK FAILED: ' + msg)
  console.log(cond ? '✓' : '✗', msg)
}
const shot = (name) => win.screenshot({ path: join(shots, `${name}.png`) })
const visible = (locator, timeout) => locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false)
const nav = (name) => win.getByRole('button', { name }).first().click()
const rest = async (method, path, body) => {
  const res = await fetch(BACKEND + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  return res.status === 204 ? null : res.json()
}

// ---------------- 1. 托管后端启动 ----------------
let t0 = Date.now()
while (!(await health()) && Date.now() - t0 < 600_000) await new Promise((r) => setTimeout(r, 1000))
await win.waitForFunction(() => !/后端启动中|后端出错|已停止/.test(document.querySelector('header')?.innerText ?? ''), null, {
  timeout: 600_000
})
check(!!(await health()), `后端由应用启动（${((Date.now() - t0) / 1000).toFixed(1)}s）`)

// ---------------- 2. 安装推理程序（预装时只检查状态） ----------------
await nav('模型')
await win.getByRole('button', { name: '翻译模型', exact: true }).click()
const runtimeCard = win.getByTestId('llm-runtime-card')
if (llamaDir) {
  check(await visible(runtimeCard.getByText(/已随应用预装 · b\d+/), 30_000), '预装的推理程序直接可用')
  check((await runtimeCard.getByRole('button', { name: '卸载' }).count()) === 0, '预装的推理程序不能卸载')
} else {
  await runtimeCard.getByRole('button', { name: '安装' }).click()
  t0 = Date.now()
  check(await visible(runtimeCard.getByText(/已安装 · b\d+/), 600_000), `推理程序安装完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
  check(existsSync(join(testData, 'runtimes')), '推理程序安装在测试数据目录中')
}

// ---------------- 3. 导入 GGUF，设为翻译模型并加载 ----------------
await win.getByRole('button', { name: '导入 GGUF' }).click()
const imported = win.locator('div.bg-card').filter({ has: win.getByText('本地导入', { exact: true }) })
check(await visible(imported, 30_000), '导入本地 GGUF')
const importedText = await imported.innerText()
if (/index[-_ ]?translate/i.test(basename(gguf))) check(importedText.includes('专用优化'), '识别为 Index-Translate 档案')
check(await visible(imported.getByText('当前翻译模型'), 5000), '唯一的翻译模型自动作为当前翻译模型')
await runtimeCard.getByRole('button', { name: '加载' }).click()
t0 = Date.now()
check(await visible(runtimeCard.getByText(/运行中 ·/), 180_000), `模型加载完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
await shot('01-model-running')

// ---------------- 4. 术语表 + 翻译文件任务 ----------------
await nav('设置')
await win.getByPlaceholder(/千问 = Qwen/).fill('千问 = Qwen\n悬浮字幕 = overlay captions')
const segments = [
  '大家好，今天我们来介绍千问语音识别模型。',
  '这个版本的悬浮字幕支持双语显示。',
  '欢迎大家下载试用，有问题可以随时反馈。'
].map((text, i) => ({ id: `s${i}`, start: i * 3, end: i * 3 + 2.5, text, language: 'zh' }))
await rest('POST', '/v1/tasks/import', { fileName: 'llm-smoke', duration: 9, language: 'zh', segments })
await nav('转写')
const item = win.locator('aside [role="button"]').filter({ hasText: 'llm-smoke' })
await item.click()
await win.getByRole('button', { name: '翻译…' }).click()
const dialog = win.getByRole('dialog')
check(await visible(dialog.getByText(/内置 ·/), 5000), '翻译对话框显示内置模型')
await dialog.getByRole('button', { name: '开始翻译' }).click()
t0 = Date.now()
await win.waitForFunction(() => document.querySelectorAll('p.text-primary\\/90').length >= 3, null, { timeout: 120_000 }).catch(() => {})
const translations = await win.locator('p.text-primary\\/90').allInnerTexts()
check(translations.length >= 3, `任务译文全部完成（${((Date.now() - t0) / 1000).toFixed(1)}s）：${JSON.stringify(translations)}`)
check(/Qwen/.test(translations[0] ?? ''), '术语表生效（千问 → Qwen）')
check(/overlay captions/i.test(translations[1] ?? ''), '术语表生效（悬浮字幕 → overlay captions）')
await shot('02-translated')

// ---------------- 5. 开放给其他程序：固定端口 + Key ----------------
await rest('PUT', '/v1/llm/server/config', { port: EXPOSE_PORT }) // 避开默认端口，防止与用户自己的服务冲突
await nav('设置')
await win.getByText('允许其他程序使用', { exact: true }).click()
await win.waitForFunction(
  (url) => [...document.querySelectorAll('input[readonly]')].some((e) => e.value === url),
  `http://127.0.0.1:${EXPOSE_PORT}/v1`,
  { timeout: 30_000 }
)
let state = null
for (let end = Date.now() + 180_000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
  state = await rest('GET', '/v1/llm')
  if (state.server.status === 'running' && state.server.baseUrl) break
}
check(state?.server.status === 'running', '开放后服务以固定端口重启')
const ask = (key) =>
  fetch(`${state.server.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: state.server.modelId, messages: [{ role: 'user', content: '把下面的文本翻译成英文，不要额外解释。\n\n你好，世界' }], max_tokens: 32 })
  })
const ok = await ask(state.server.apiKey)
const reply = ok.ok ? (await ok.json()).choices?.[0]?.message?.content : ''
check(ok.ok && /hello/i.test(reply), `其他程序用 Key 调用成功：${JSON.stringify(reply)}`)
check((await ask(null)).status === 401, '不带 Key 的请求被拒绝（401）')
await win.getByText('允许其他程序使用', { exact: true }).scrollIntoViewIfNeeded()
await shot('03-settings-expose')
await win.getByText('允许其他程序使用', { exact: true }).click()

// ---------------- 6. 移除正在使用的模型 ----------------
await nav('模型')
await win.getByRole('button', { name: '翻译模型', exact: true }).click()
await imported.getByRole('button', { name: '移除' }).click()
check(await visible(runtimeCard.getByText(/未运行/), 30_000), '移除正在使用的模型后服务停止')
check((await imported.count()) === 0 && existsSync(gguf), '导入的模型从列表移除，文件保留')

// ---------------- 7. 退出 ----------------
await app.close()
await new Promise((r) => setTimeout(r, 3000))
check(!(await health()), '关闭应用后后端已结束')
check(llamaProcs() <= procsBefore, '没有残留的 llama-server 进程')
profile.cleanup()
zipServer?.close()
rmSync(testData, { recursive: true, force: true })

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('OK')
