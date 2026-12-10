// 打包产物的端到端检查：解压 zip 到全新目录，启动打包好的 Audioer.exe。
//   node scripts/smoke-package.mjs <zip> <工作目录> <语音目录> [--mirror=china|official] [--measure-only] [--import-model=<目录>] [--gguf=<文件>]
// - 便携版：走首次运行安装向导（安装运行环境），确认后端启动
// - 离线完整包：确认不出现安装向导、直接启动，且后端识别出预装的 llama.cpp 推理程序；
//   传 --gguf 时再导入该翻译模型并在打包版中加载，确认 llama-server 用上了 GPU（加载前后显存增加）
// - 然后下载（或用 --import-model 导入已有的）Whisper turbo，做一次英文文件转写，确认打包的 Python / PyTorch / CUDA 可用
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const [zip, workDir, speechDir] = process.argv.slice(2, 5).map((p) => p && resolve(p))
if (!zip || !workDir || !speechDir) {
  console.error('usage: node scripts/smoke-package.mjs <zip> <work-dir> <speech-dir> [--mirror=china|official] [--measure-only] [--import-model=<dir>] [--gguf=<file>]')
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

// 解压到全新目录（Windows 自带 bsdtar 可解 zip）
rmSync(workDir, { recursive: true, force: true })
mkdirSync(workDir, { recursive: true })
const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
let t0 = Date.now()
execFileSync(tar, ['-x', '-f', zip, '-C', workDir])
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
const isOffline = existsSync(join(root, 'runtime'))
if (isOffline) {
  check(!sawSetup, '离线完整包：没有出现安装向导')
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

// ---------------- 内置翻译：离线包预装的 llama.cpp ----------------
const api = async (path, body) => {
  const r = await fetch(`${BACKEND}${path}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!r.ok) throw new Error(`${path}：HTTP ${r.status} ${await r.text()}`)
  return r.status === 204 || r.status === 202 ? null : r.json()
}
const llmRuntime = (await api('/v1/llm')).runtime
if (isOffline) {
  check(existsSync(join(root, 'llama.cpp', 'llama-server.exe')), '离线完整包：llama.cpp 预装在 exe 旁的 llama.cpp/')
  check(llmRuntime.status === 'installed' && llmRuntime.bundled === true, `离线完整包：后端识别为预装的推理程序（${llmRuntime.status}${llmRuntime.bundled ? '，预装' : ''}）`)
}
if (gguf) {
  if (llmRuntime.status !== 'installed') {
    check(false, '传了 --gguf，但推理程序未安装（只有离线完整包预装）')
  } else {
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

await app.close()
await new Promise((r) => setTimeout(r, 2000))
check(!(await health()), '关闭应用后后端进程已结束')
profile.cleanup()

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('OK')
