// 运行环境增量更新的端到端检查（应用升级改了依赖时自动更新已有的运行环境）：
//   node scripts/smoke-runtime-update.mjs <截图目录> [--app=<打包目录>]
// 先 pnpm dist（用其中的 release/win-unpacked，或用 --app 指定解压后的便携版目录，需为精简版：没有 exe 旁的 runtime/）。
//
// 在临时数据目录中伪造一个“旧版本”的运行环境：按打包附带的新清单为每个包写入假的 dist-info（只有元数据、没有实际文件，
// 免去约 3 GB 的下载），其中一个小包（annotated-doc）版本落后、另有一个新清单中已没有的包，
// 基础清单与 Qwen3-ASR 运行组件的标记哈希为旧值。然后：
//   1. 离线启动（UV_OFFLINE=1）：确认自动开始更新，下载失败后显示原因、“重试更新”与“完整重新安装”，运行环境仍标记为待更新
//   2. 联网启动：确认自动增量更新，只安装版本变化的小包、卸载多余的包，写入新的标记，删除更新标记与下载缓存
// 假运行环境不能真正运行，更新完成后后端启动失败属预期，不检查。使用独立端口与临时数据目录，不读写用户数据。
import { _electron as electron } from 'playwright-core'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const shotsDir = process.argv[2] && resolve(process.argv[2])
if (!shotsDir) {
  console.error('usage: node scripts/smoke-runtime-update.mjs <screenshot-dir> [--app=<packaged dir>]')
  process.exit(2)
}
const appDir = resolve(process.argv.find((a) => a.startsWith('--app='))?.slice('--app='.length) ?? 'release/win-unpacked')
const exe = join(appDir, 'Audioer.exe')
const resources = join(appDir, 'resources', 'backend')
if (!existsSync(exe) || !existsSync(join(resources, 'requirements.txt'))) {
  console.error(`找不到打包产物：${exe}（先运行 pnpm dist）`)
  process.exit(2)
}
if (existsSync(join(appDir, 'runtime'))) {
  console.error('请使用精简版（exe 旁不能有预装的 runtime/）')
  process.exit(2)
}
mkdirSync(shotsDir, { recursive: true })

const errors = []
const check = (cond, msg) => {
  if (!cond) errors.push('CHECK FAILED: ' + msg)
  console.log(cond ? '✓' : '✗', msg)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// 与主进程 runtime-update.ts 的 fileHash / 后端 components._file_hash 相同：sha256 前 16 位
const fileHash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

// ---------------- 伪造旧版本的运行环境 ----------------
const dataDir = mkdtempSync(join(tmpdir(), 'audioer-rtupdate-'))
const runtime = join(dataDir, 'runtime')
mkdirSync(runtime, { recursive: true })
const requirements = join(resources, 'requirements.txt')
const qwenManifest = join(resources, 'components', 'qwen.txt')
const entries = (file) =>
  readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => /^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)/.exec(l))
    .filter(Boolean)
    .map((m) => ({ name: m[1], version: m[2] }))

/** 写一个只有元数据的假包（RECORD 列出其文件，uv 卸载 / 替换版本时据此删除） */
const fakeDist = (name, version, files = {}) => {
  const info = `${name.replace(/[-.]+/g, '_')}-${version}.dist-info`
  mkdirSync(join(runtime, info), { recursive: true })
  const all = {
    ...files,
    [`${info}/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
    [`${info}/INSTALLER`]: 'uv\n'
  }
  for (const [rel, content] of Object.entries(all)) writeFileSync(join(runtime, rel), content)
  writeFileSync(join(runtime, info, 'RECORD'), [...Object.keys(all), `${info}/RECORD`].map((f) => `${f},,`).join('\n') + '\n')
  return info
}

const OUTDATED = 'annotated-doc'
const base = entries(requirements)
const target = base.find((e) => e.name.toLowerCase() === OUTDATED)
if (!target) {
  console.error(`新清单中没有 ${OUTDATED}，请换一个小包`)
  process.exit(2)
}
for (const e of [...base, ...entries(qwenManifest)]) {
  if (e.name.toLowerCase() !== OUTDATED) fakeDist(e.name, e.version)
}
const oldInfo = fakeDist(OUTDATED, '0.0.1')
const obsoleteInfo = fakeDist('audioer-obsolete', '1.0', { 'audioer_obsolete.py': '# 新清单中已没有的包\n' })
writeFileSync(join(runtime, '.audioer-runtime.json'), JSON.stringify({ requirements: 'old-base-hash', installedAt: '2026-01-01T00:00:00Z' }))
writeFileSync(join(runtime, '.audioer-component-qwen.json'), JSON.stringify({ requirements: 'old-qwen-hash' }))
console.log(`伪造运行环境：${runtime}（${readdirSync(runtime).length} 项）`)

// ---------------- 启动打包版 ----------------
const PORT = 8772
async function launch(env, name) {
  const profile = makeTestProfile({ dataDir, port: PORT })
  const app = await electron.launch({
    executablePath: exe,
    args: [profile.arg, '--lang=zh-CN'],
    cwd: appDir,
    env: { ...process.env, ...env }
  })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(`${name}: ${e}`))
  await win.waitForLoadState('domcontentloaded')
  const close = async () => {
    await app.close().catch(() => {})
    profile.cleanup()
  }
  return { app, win, close, shot: (n) => win.screenshot({ path: join(shotsDir, `${n}.png`) }) }
}

try {
  // 1. 离线：自动开始的更新失败
  {
    const { win, close, shot } = await launch({ UV_OFFLINE: '1' }, 'offline')
    check(await win.getByRole('heading', { name: '正在更新运行环境' }).waitFor({ timeout: 20000 }).then(() => true, () => false), '依赖有变化时显示“正在更新运行环境”')
    const failed = win.getByText(/^更新失败：/)
    check(await failed.waitFor({ timeout: 120000 }).then(() => true, () => false), '离线时更新失败并显示原因')
    check(await win.getByRole('button', { name: '重试更新' }).isVisible(), '可以重试更新')
    check(await win.getByRole('button', { name: '完整重新安装' }).isVisible(), '可以选择完整重新安装')
    check(!(await win.getByText('首次运行：安装识别引擎').isVisible()), '不显示首次安装的标题')
    check((await win.locator('header').innerText()).includes('需要更新运行环境'), '标题栏显示“需要更新运行环境”')
    await shot('r1-update-failed')
    check(existsSync(join(runtime, '.audioer-runtime-updating')), '更新未完成：保留更新标记，下次启动继续')
    check(readJson(join(runtime, '.audioer-runtime.json'))?.requirements === 'old-base-hash', '更新未完成：不写新的标记')
    const plan = (await win.evaluate(() => window.audioer.backend.getLogs())).find((l) => l.includes('增量更新运行环境')) ?? ''
    console.log('  ' + plan)
    check(/安装 1 个包，卸载 1 个包；运行组件：qwen/.test(plan), '更新计划：只安装版本变化的 1 个包、卸载 1 个多余的包，含装过的运行组件')
    check(!existsSync(join(runtime, 'audioer_obsolete.py')), '安装前已卸载多余的包（重试时不再重复）')
    await close()
  }

  // 2. 联网：自动增量更新
  {
    const { win, close, shot } = await launch({}, 'online')
    check(await win.getByTestId('setup-progress').waitFor({ timeout: 20000 }).then(() => true, () => false), '自动开始更新并显示进度')
    await shot('r2-updating')
    const t0 = Date.now()
    let marker = null
    while (Date.now() - t0 < 180000) {
      marker = readJson(join(runtime, '.audioer-runtime.json'))
      if (marker?.requirements !== 'old-base-hash') break
      await sleep(500)
    }
    check(marker?.requirements === fileHash(requirements), `基础标记更新为新清单的哈希（${((Date.now() - t0) / 1000).toFixed(0)}s）`)
    check(marker?.installedAt === '2026-01-01T00:00:00Z' && !!marker?.updatedAt, '保留首次安装时间并记录更新时间')
    check(readJson(join(runtime, '.audioer-component-qwen.json'))?.requirements === fileHash(qwenManifest), '装过的 Qwen3-ASR 运行组件标记一并更新')
    check(!existsSync(join(runtime, '.audioer-runtime-updating')), '删除更新标记')
    check(!existsSync(join(runtime, '.audioer-update-cache')), '删除下载缓存')
    const after = readdirSync(runtime)
    check(!after.includes(oldInfo), `替换了旧版本的 ${OUTDATED}`)
    const newInfo = after.find((n) => n.toLowerCase().startsWith(`${OUTDATED.replace(/-/g, '_')}-${target.version}.dist-info`))
    check(!!newInfo && existsSync(join(runtime, newInfo, 'RECORD')), `安装了新清单中的 ${OUTDATED} ${target.version}`)
    check(!after.includes(obsoleteInfo) && !after.includes('audioer_obsolete.py'), '卸载了新清单中已没有的包')
    const logs = await win.evaluate(() => window.audioer.backend.getLogs())
    const planLine = logs.find((l) => l.includes('增量更新运行环境')) ?? ''
    console.log('  ' + planLine)
    check(/安装 1 个包，卸载 0 个包；运行组件：qwen/.test(planLine), '重试时的计划：只剩上次没装上的 1 个包')
    await sleep(1000)
    await shot('r3-after-update')
    await close()
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true })
}

console.log(errors.length ? `\nFAILED:\n${errors.join('\n')}` : '\nruntime update smoke OK')
process.exit(errors.length ? 1 : 0)
