// 打包产物的端到端检查：解压便携版（精简版 zip / 完整版 7z）到全新目录，启动打包好的 Audioer.exe。
//   node scripts/smoke-package.mjs <zip|7z> <工作目录> <语音目录> [--mirror=china|official] [--measure-only] [--import-model=<目录>] [--gguf=<文件>]
// - 精简版：走首次运行安装向导（安装运行环境），确认后端启动
// - 完整版：确认不出现安装向导、直接启动（运行环境预装在 exe 旁的 runtime/）
// - 传 --gguf 时导入该翻译模型（推理程序未安装则先经后端安装 llama.cpp）并在打包版中加载，确认 llama-server 用上了 GPU
// - 然后下载（或用 --import-model 导入已有的）Whisper turbo，做一次英文文件转写，确认打包的 Python / PyTorch / CUDA 可用
// - 最后在“模型”页下载 Qwen3-ASR 0.6B：确认先安装 Qwen3-ASR 运行组件（从 PyPI 下载约 180 MB），装好后开始下载模型文件即取消
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const [zip, workDir, speechDir] = process.argv.slice(2, 5).map((p) => p && resolve(p))
if (!zip || !workDir || !speechDir) {
  console.error('usage: node scripts/smoke-package.mjs <zip|7z> <work-dir> <speech-dir> [--mirror=china|official] [--measure-only] [--import-model=<dir>] [--gguf=<file>]')
  process.exit(2)
}
// 默认使用安装向导测速推荐的下载源；--mirror 强制指定；--measure-only 只检查测速后退出
const forcedMirror = process.argv.find((a) => a.startsWith('--mirror='))?.slice('--mirror='.length)
const measureOnly = process.argv.includes('--measure-only')
const importModel = process.argv.find((a) => a.startsWith('--import-model='))?.slice('--import-model='.length)
const gguf = process.argv.find((a) => a.startsWith('--gguf='))?.slice('--gguf='.length)
const en = join(speechDir, readdirSync(speechDir).find((f) => /^en_.*\.wav$/i.test(f)))
const BACKEND = 'http://127.0.0.1:8765'
const health = async () => {
  try {
    return await (await fetch(`${BACKEND}/v1/health`, { signal: AbortSignal.timeout(1500) })).json()
  } catch {
    return null
  }
}
if (await health()) {
  console.error('端口 8765 上已有后端在运行，请先关闭')
  process.exit(2)
}

// 解压到全新目录：zip 用 Windows 自带的 bsdtar；7z 用 electron-builder 自带的 7za
// （Windows 10 的 bsdtar 不含 LZMA 解码器，解不了 7z，与打包时 package.mjs 用同一个工具）
rmSync(workDir, { recursive: true, force: true })
mkdirSync(workDir, { recursive: true })
let t0 = Date.now()
if (zip.toLowerCase().endsWith('.7z')) {
  const builderRequire = createRequire(createRequire(import.meta.url).resolve('electron-builder/package.json'))
  const { getPath7za } = builderRequire('app-builder-lib/out/toolsets/7zip.js')
  execFileSync(await getPath7za(), ['x', '-y', '-bso0', '-bsp0', `-o${workDir}`, zip])
} else {
  execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-x', '-f', zip, '-C', workDir])
}
const root = join(workDir, 'Audioer')
const exe = join(root, 'Audioer.exe')
console.log(`解压完成（${((Date.now() - t0) / 1000).toFixed(0)}s）：${root}`)

const errors = []
const check = (cond, msg) => {
  if (!cond) errors.push('CHECK FAILED: ' + msg)
  console.log(cond ? '✓' : '✗', msg)
}

// 独立的临时用户配置：打包版默认也使用 %APPDATA%\Audioer，测试不能动用户的设置
// （不指定数据目录：验证便携版默认把数据放在解压目录内）
const profile = makeTestProfile()
const app = await electron.launch({ executablePath: exe, args: [profile.arg, '--lang=zh-CN'], cwd: root })
await app.evaluate(({ dialog }) => {
  globalThis.__picks = []
  dialog.showOpenDialog = async () => {
    const next = globalThis.__picks.shift()
    return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] }
  }
})
const pick = (p) => app.evaluate((_e, v) => globalThis.__picks.push(v), p)
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
await win.waitForLoadState('domcontentloaded')
const shot = (name) => win.screenshot({ path: join(workDir, `${name}.png`) })

// ---------------- 首次运行：安装向导 ----------------
const setupTitle = win.getByText('首次运行：安装识别引擎')
const sawSetup = await setupTitle.waitFor({ timeout: 15000 }).then(() => true, () => false)
const isFull = existsSync(join(root, 'runtime'))
const runtimeDir = isFull ? join(root, 'runtime') : join(root, 'data', 'runtime')
if (isFull) {
  check(!sawSetup, '完整版：没有出现安装向导')
  check(!existsSync(join(root, 'llama.cpp')), '完整版不预装 llama.cpp（下载翻译模型时安装）')
} else {
  check(sawSetup, '便携版首次运行显示安装向导')
  // 等测速完成，打印各源结果
  await win.getByRole('button', { name: '重新测速' }).waitFor({ timeout: 60000 })
  const options = await win.locator('section button.rounded-xl').allInnerTexts()
  for (const o of options) console.log('  测速：', o.replace(/\s+/g, ' '))
  const recommendedText = options.find((o) => o.includes('推荐（测速更快）')) ?? ''
  check(options.some((o) => /MB\/s|不可用/.test(o)), `测速完成，推荐：${recommendedText.split('\n')[0] || '无'}`)
  await shot('p1-setup')
  // 国内镜像下可在向导里更换 PyPI / PyTorch 镜像，官方源下不显示；之后恢复为测速推荐的源（--mirror 可强制指定）
  const card = (text) => win.locator('section button.rounded-xl').filter({ hasText: text })
  await card('国内镜像').click()
  check(await win.getByTestId('setup-mirrors').isVisible(), '选择国内镜像时可更换 PyPI / PyTorch 镜像')
  await card('官方源').click()
  check(!(await win.getByTestId('setup-mirrors').isVisible()), '选择官方源时不显示镜像选择')
  const useMirror = forcedMirror ? forcedMirror === 'china' : recommendedText.includes('国内镜像')
  await card(useMirror ? '国内镜像' : '官方源').click()
  if (measureOnly) {
    await app.close()
    profile.cleanup()
    console.log(errors.length ? errors.join('\n') : 'OK（仅测速）')
    process.exit(errors.length ? 1 : 0)
  }
  await win.getByRole('button', { name: '开始安装' }).click()
  t0 = Date.now()
  await win.getByText('正在下载并安装 PyTorch').waitFor({ timeout: 30000 })
  await win.waitForTimeout(20000)
  await shot('p2-installing')
  // 安装 + 后端启动：等安装向导消失且后端健康
  while (!(await health())) {
    if (Date.now() - t0 > 40 * 60 * 1000) throw new Error('运行环境安装超时')
    if (await win.getByText('安装失败').count()) throw new Error('运行环境安装失败：' + (await win.getByText('安装失败').innerText()))
    await new Promise((r) => setTimeout(r, 2000))
  }
  check(true, `运行环境安装完成并启动后端（${((Date.now() - t0) / 60000).toFixed(1)} 分钟）`)
  check(existsSync(join(root, 'data', 'runtime', '.audioer-runtime.json')), '运行环境装在便携目录的 data/runtime/')
  check(!existsSync(join(root, 'data', 'runtime.cache')) && !existsSync(join(root, 'data', 'runtime.installing')), '安装缓存与临时目录已清理')
}

t0 = Date.now()
while (!(await health()) && Date.now() - t0 < 120000) await new Promise((r) => setTimeout(r, 1000))
const h = await health()
check(h?.dataDir === join(root, 'data'), `后端数据目录为解压目录下的 data/（${h?.dataDir}）`)
check(h?.device === 'cuda', `打包的 PyTorch 可用 CUDA（device=${h?.device}）`)
await win.waitForFunction(() => !/后端启动中|需要安装|正在安装/.test(document.querySelector('header')?.innerText ?? ''), null, { timeout: 60000 })

// ---------------- 内置翻译：llama.cpp 推理程序 + GPU ----------------
const api = async (path, body) => {
  const r = await fetch(`${BACKEND}${path}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!r.ok) throw new Error(`${path}：HTTP ${r.status} ${await r.text()}`)
  return r.status === 204 || r.status === 202 ? null : r.json()
}
if (gguf) {
  // 两种版本都不预装推理程序：先经后端安装（与下载翻译模型时顺带安装相同）
  let llmRuntime = (await api('/v1/llm')).runtime
  if (llmRuntime.status !== 'installed') {
    await api('/v1/llm/runtime/install', {})
    t0 = Date.now()
    do {
      await new Promise((r) => setTimeout(r, 2000))
      llmRuntime = (await api('/v1/llm')).runtime
    } while (llmRuntime.status === 'installing' && Date.now() - t0 < 600000)
    check(llmRuntime.status === 'installed', `安装 llama.cpp 推理程序（${llmRuntime.status}${llmRuntime.error ? '：' + llmRuntime.error : ''}）`)
  }
  if (llmRuntime.status === 'installed') {
    // llama.cpp 找不到 CUDA 运行库时会静默退回 CPU（新版默认日志也不再输出卸载层数），以加载前后的显存变化为准
    const gpuMemMB = () => {
      try {
        return Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).split(/\r?\n/)[0])
      } catch {
        return NaN
      }
    }
    const model = await api('/v1/models/import-gguf', { path: resolve(gguf) })
    const memBefore = gpuMemMB()
    t0 = Date.now()
    await api('/v1/llm/server/start', { modelId: model.id })
    let server
    do {
      await new Promise((r) => setTimeout(r, 1000))
      server = (await api('/v1/llm')).server
    } while (server.status === 'starting' && Date.now() - t0 < 180000)
    check(server.status === 'running', `打包版加载翻译模型（${server.status}，${((Date.now() - t0) / 1000).toFixed(1)}s${server.error ? '：' + server.error : ''}）`)
    const memGrowth = gpuMemMB() - memBefore
    check(memGrowth > 500, `llama-server 使用 GPU（加载后显存 +${memGrowth} MB）`)
    await api('/v1/llm/server/stop', {})
  }
}

// ---------------- 模型 + 转写 ----------------
const nav = (name) => win.getByRole('button', { name }).first().click()
const card = () => win.locator('div.rounded-xl').filter({ hasText: 'Whisper large-v3 turbo' }).first()
await nav('模型')
if (importModel) {
  await card().getByRole('button', { name: '手动下载' }).click()
  await pick(importModel)
  await win.getByRole('button', { name: '从其他文件夹导入…' }).click()
} else {
  await card().getByRole('button', { name: '下载', exact: true }).click()
}
await card().getByText('已安装').waitFor({ timeout: 900000 })
check(true, importModel ? '导入已有模型' : '下载模型')

await pick(en)
await win.keyboard.press('Control+o')
await win.getByRole('button', { name: '开始转写' }).click()
await win.waitForFunction(() => /Hello everyone/i.test(document.body.innerText), null, { timeout: 300000 })
check(true, '打包版英文文件转写成功')
await shot('p3-transcribed')

// ---------------- 运行组件：下载 Qwen3-ASR 模型时先安装其依赖 ----------------
const marker = join(runtimeDir, '.audioer-component-qwen.json')
check(!existsSync(marker) && h?.engines?.['qwen3-asr']?.includes('运行组件'), `运行环境不含 Qwen3-ASR 依赖（${h?.engines?.['qwen3-asr']}）`)
await nav('模型')
const qwenCard = win.locator('div.rounded-xl').filter({ hasText: 'Qwen3-ASR 0.6B' }).first()
check(await qwenCard.getByTestId('component-hint').isVisible(), 'Qwen3-ASR 模型卡片提示需安装运行组件')
await qwenCard.getByRole('button', { name: '下载', exact: true }).click()
await qwenCard.getByText(/正在安装 Qwen3-ASR 运行组件/).waitFor({ timeout: 30000 })
await shot('p4-component')
t0 = Date.now()
// 组件装好后进入下载模型文件阶段（“正在连接下载源” / “下载中”），此时取消下载
await qwenCard.getByText(/正在连接下载源|下载中/).waitFor({ timeout: 900000 })
check(true, `安装 Qwen3-ASR 运行组件（${((Date.now() - t0) / 1000).toFixed(0)}s）`)
await qwenCard.getByRole('button', { name: '取消' }).click()
check(existsSync(marker), `运行组件装在运行环境目录（${marker}）`)
check((await health())?.engines?.['qwen3-asr'] === 'ok', '后端可以导入 Qwen3-ASR 依赖')
await qwenCard.getByRole('button', { name: '下载', exact: true }).waitFor({ timeout: 30000 })
check(!(await qwenCard.getByTestId('component-hint').isVisible()), '组件装好后不再提示')

await app.close()
await new Promise((r) => setTimeout(r, 2000))
check(!(await health()), '关闭应用后后端进程已结束')
profile.cleanup()

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('OK')
