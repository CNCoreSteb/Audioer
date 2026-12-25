// 打包 Windows 版本：精简版 / 完整版，各有便携版与安装版。
//   node scripts/package.mjs                       精简版（首次运行时在线安装运行环境）
//   node scripts/package.mjs --full                另外生成完整版（预装运行环境，无需安装向导）
//   node scripts/package.mjs --full=portable       精简版 + 完整便携版；与下一条合起来等于 --full，供 release.yml 在两台机器上
//   node scripts/package.mjs --full=setup          只生成完整安装版；      同时进行（两次压缩各约 20 分钟）
//   node scripts/package.mjs --full --mirror=china 预装时使用国内镜像（默认镜像组合见 src/shared/download.ts）；
//                                                  auto（默认）测速选择，official 直连官方源
// 两种版本都不预装按需下载的部分：语音识别 / 翻译模型、llama.cpp 推理程序（下载翻译模型时安装）、
// 运行组件（如 Qwen3-ASR 的依赖，下载 Qwen3-ASR 模型时安装，清单见 build/backend/components/）。
// 产物位于 release/：
//   Audioer-<版本>-win-x64-lite-portable.zip   精简便携版（数据默认在解压目录的 data/）
//   Audioer-<版本>-win-x64-lite-setup.exe      精简安装版（全机安装，数据默认在安装目录的 data\，见 resources/installer.nsh）
//   Audioer-<版本>-win-x64-full-portable.7z    完整便携版（仅 --full；7z 压缩，zip 会超过 2 GB）
//   Audioer-<版本>-win-x64-full-setup.exe      完整安装版（仅 --full）
// 网络较慢时可设置 ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR（如 npmmirror）。
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const appDir = resolve(import.meta.dirname, '..')
const backendDir = resolve(appDir, '..', 'backend')
const build = join(appDir, 'build')
const release = join(appDir, 'release')
// 要生成的部分：lite 精简版（两种）、portable 完整便携版、setup 完整安装版
const FULL_PARTS = { '--full': ['lite', 'portable', 'setup'], '--full=portable': ['lite', 'portable'], '--full=setup': ['setup'] }
const fullArg = process.argv.find((a) => a.startsWith('--full'))
const parts = fullArg ? FULL_PARTS[fullArg] : ['lite']
if (!parts) throw new Error(`不支持的参数 ${fullArg}，可用：${Object.keys(FULL_PARTS).join(' ')}`)
const mirror = process.argv.find((a) => a.startsWith('--mirror='))?.slice('--mirror='.length) ?? 'auto'
const version = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version
const isWin = process.platform === 'win32'
const artifact = (variant, kind, ext) => `Audioer-${version}-win-x64-${variant}-${kind}.${ext}`
// 按需安装的运行组件：组件 id → backend/pyproject.toml 中对应的可选依赖组（后端 components.py 中的 COMPONENTS 与之对应）
const COMPONENTS = { qwen: 'qwen' }

const step = (msg) => console.log(`\n== ${msg}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: appDir, shell: isWin, ...opts })
const capture = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim()
const sizeMB = (p) => (statSync(p).size / 2 ** 20).toFixed(0)

// ---------------------------------------------------------------- 1. 准备 build/
step('准备 build/：后端源码、依赖清单、Python、uv')
rmSync(build, { recursive: true, force: true })
mkdirSync(join(build, 'backend'), { recursive: true })
cpSync(join(backendDir, 'src', 'audioer_backend'), join(build, 'backend', 'src', 'audioer_backend'), {
  recursive: true,
  filter: (src) => !src.includes('__pycache__')
})
// 带哈希的精确依赖清单（与开发环境的 uv.lock 完全一致）：基础清单不含任何可选组
const exportRequirements = (extra) =>
  capture('uv', ['export', '--frozen', '--no-dev', ...(extra ? ['--extra', extra] : []), '--no-emit-project', '--no-header'], {
    cwd: backendDir
  })
/** 拆成每个包一块（续行与哈希行跟随所属的包），返回 [包名, 文本] */
const requirementBlocks = (text) => {
  const blocks = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line) && blocks.length) blocks[blocks.length - 1].push(line)
    else blocks.push([line])
  }
  return blocks.map((b) => [b[0].split(/[=<>~!;\s[]/)[0].toLowerCase().replace(/[-_.]+/g, '-'), b.join('\n')])
}
const requirements = exportRequirements()
writeFileSync(join(build, 'backend', 'requirements.txt'), requirements + '\n')
const baseNames = new Set(requirementBlocks(requirements).map(([name]) => name))
console.log(`requirements.txt：${baseNames.size} 个包`)
// 运行组件清单：带该可选组导出的清单中、基础清单没有的包（同一次解析，共有依赖的版本完全一致，可 --no-deps 叠加安装）
mkdirSync(join(build, 'backend', 'components'), { recursive: true })
for (const [id, extra] of Object.entries(COMPONENTS)) {
  const only = requirementBlocks(exportRequirements(extra)).filter(([name]) => !baseNames.has(name))
  if (!only.length) throw new Error(`运行组件 ${id} 的清单为空`)
  writeFileSync(join(build, 'backend', 'components', `${id}.txt`), only.map(([, text]) => text).join('\n') + '\n')
  console.log(`components/${id}.txt：${only.length} 个包`)
}

// Python：复制 uv 管理的独立 Python（python-build-standalone，可重定位）。
// 不用 `uv python find`：在项目目录下它会返回 .venv 里的解释器；这里取已安装的最新 3.12，没有则先安装。
function managedPython312() {
  const list = () =>
    JSON.parse(capture('uv', ['python', 'list', '--only-installed', '--managed-python', '3.12', '--output-format', 'json']))
  let found = list()
  if (!found.length) {
    run('uv', ['python', 'install', '3.12'])
    found = list()
  }
  if (!found.length) throw new Error('未找到 uv 管理的 Python 3.12')
  return found[0].path // 已按版本从新到旧排列
}
const python = managedPython312()
const pythonHome = dirname(python)
if (!/3\.12\./.test(capture(python, ['--version']))) throw new Error(`需要 Python 3.12，找到 ${python}`)
cpSync(pythonHome, join(build, 'python'), { recursive: true, filter: (src) => !src.includes('__pycache__') })
console.log(`Python：${pythonHome}`)

// uv.exe：使用当前开发环境的 uv
const uv = capture(isWin ? 'where' : 'which', ['uv']).split(/\r?\n/)[0]
mkdirSync(join(build, 'uv'), { recursive: true })
cpSync(uv, join(build, 'uv', isWin ? 'uv.exe' : 'uv'))
console.log(`uv：${uv}（${capture(uv, ['--version'])}）`)

// ---------------------------------------------------------------- 2. 编译与打包
step('编译（electron-vite build）')
run('pnpm', ['exec', 'electron-vite', 'build'])

const lite = parts.includes('lite')
step(`electron-builder：便携目录${lite ? ' + 精简安装版' : ''}`)
rmSync(release, { recursive: true, force: true })
// 不指定目标时按 electron-builder.yml 生成 dir 与 nsis
run('pnpm', ['exec', 'electron-builder', '--win', ...(lite ? [] : ['dir']), '--x64', '--publish', 'never'])

const unpacked = join(release, 'win-unpacked')
if (!existsSync(join(unpacked, 'Audioer.exe'))) throw new Error('未找到 release/win-unpacked/Audioer.exe')

// 必须用 Windows 自带的 bsdtar：PATH 里可能先找到 Git 的 GNU tar，它不支持 -s 改名与 zip 格式
const tar = isWin ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'bsdtar'

/**
 * 用 bsdtar 打 zip（支持 zip64，大于 4 GB 也可以），压缩包内顶层目录为 Audioer/。
 * Windows 自带的 bsdtar 不支持 -s 改名，所以临时把 win-unpacked 改名为 Audioer 再打包。
 */
function zipDir(out) {
  rmSync(out, { force: true })
  const named = join(release, 'Audioer')
  renameSync(unpacked, named)
  try {
    run(tar, ['-a', '-c', '-f', out, '-C', release, 'Audioer'], { shell: false })
  } finally {
    renameSync(named, unpacked)
  }
  console.log(`${out}（${sizeMB(out)} MB）`)
}

if (lite) {
  step('精简便携版 zip')
  zipDir(join(release, artifact('lite', 'portable', 'zip')))
}

// ---------------------------------------------------------------- 3. 完整版
if (fullArg) {
  step(`完整版：预装运行环境（下载源：${mirror}）`)
  const runtime = join(unpacked, 'runtime')
  // 直接调用打包好的程序的安装模式，与用户首次运行时走完全相同的安装逻辑
  await new Promise((resolveP, reject) => {
    const child = spawn(join(unpacked, 'Audioer.exe'), [`--install-runtime=${runtime}`, `--mirror=${mirror}`], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let last = ''
    child.stdout.on('data', (d) => {
      for (const line of d.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        // 进度行太多，只在变化时打印
        if (line.startsWith('[progress]')) {
          if (line !== last) process.stdout.write(`\r${line}      `)
          last = line
        } else console.log(`\n${line}`)
      }
    })
    child.stderr.on('data', (d) => process.stderr.write(d))
    child.on('exit', (code) => (code === 0 ? resolveP() : reject(new Error(`运行环境安装失败（退出码 ${code}）`))))
  })

  // 完整安装版：用已预装运行环境的目录再做一次 NSIS 安装程序（--prepackaged 跳过重新打包）。
  // 运行环境装在安装目录的 runtime/（exe 旁），主进程优先使用它（src/main/runtime.ts 的 offlineRuntimeDir），不显示安装向导。
  // NSIS 安装程序上限 2 GB：不含 Qwen3-ASR 依赖与 llama.cpp 时压缩后约 1.6 GB（需关闭差分包，见 electron-builder.yml）。
  // 压缩运行环境较慢（约 20 分钟）；electron-builder 自带的 7za 为 32 位版本，实测压缩级别 7 与 9 结果完全相同，调级别无益
  if (parts.includes('setup')) {
    step('完整安装版')
    // electron-builder 压缩好目录后再把 elevate.exe 加进压缩包，结束时复制一份到目录中。上面生成精简安装版时已经留下一份，
    // 不先删掉的话，加入就成了替换固实压缩包中的文件，整个包要重新压缩一遍（多花约 20 分钟）
    rmSync(join(unpacked, 'resources', 'elevate.exe'), { force: true })
    run('pnpm', [
      'exec', 'electron-builder', '--win', 'nsis', '--x64', '--prepackaged', unpacked, '--publish', 'never',
      `-c.nsis.artifactName=${artifact('full', 'setup', '${ext}')}`
    ]) // prettier-ignore
  }

  // 完整便携版：zip 会超过 2 GB（GitHub Release 单个文件的上限），改用 7z（LZMA2）。
  // 7za 使用 electron-builder 自带的工具（与制作 NSIS 安装程序时相同，首次使用时下载到其缓存目录）
  if (parts.includes('portable')) {
    step('完整便携版 7z')
    const builderRequire = createRequire(createRequire(import.meta.url).resolve('electron-builder/package.json'))
    const { getPath7za } = builderRequire('app-builder-lib/out/toolsets/7zip.js')
    const out = join(release, artifact('full', 'portable', '7z'))
    rmSync(out, { force: true })
    const named = join(release, 'Audioer')
    renameSync(unpacked, named) // 压缩包内顶层目录为 Audioer/
    try {
      run(await getPath7za(), ['a', '-t7z', '-m0=lzma2', '-mx=7', '-mmt=on', '-bso0', '-bsp1', out, 'Audioer'], {
        cwd: release,
        shell: false
      })
    } finally {
      renameSync(named, unpacked)
    }
  }
}

step('完成')
for (const f of [
  artifact('lite', 'portable', 'zip'),
  artifact('lite', 'setup', 'exe'),
  artifact('full', 'portable', '7z'),
  artifact('full', 'setup', 'exe')
]) {
  const p = join(release, f)
  if (existsSync(p)) console.log(`  ${f}  ${sizeMB(p)} MB`)
}
