// 打包 Windows 版本。
//   node scripts/package.mjs                       便携 zip + 安装程序（首次运行时在线安装运行环境）
//   node scripts/package.mjs --offline             另外生成离线完整包（预装运行环境与 llama.cpp 推理程序，zip 约 3.3 GB）
//   node scripts/package.mjs --offline --mirror=china   预装时使用国内镜像（默认镜像组合见 src/shared/download.ts；
//                                                        llama.cpp 经默认的 GitHub 加速代理下载，仍校验 SHA-256）
// 产物位于 release/：
//   Audioer-<版本>-win-x64-portable.zip    便携版（数据默认在解压目录的 data/）
//   Audioer-<版本>-win-x64-setup.exe       安装版（数据默认在 %LOCALAPPDATA%\Audioer\data）
//   Audioer-<版本>-win-x64-offline.zip     离线完整包（仅 --offline）
// 网络较慢时可设置 ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR（如 npmmirror）。
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const appDir = resolve(import.meta.dirname, '..')
const backendDir = resolve(appDir, '..', 'backend')
const build = join(appDir, 'build')
const release = join(appDir, 'release')
const offline = process.argv.includes('--offline')
const mirror = process.argv.find((a) => a.startsWith('--mirror='))?.slice('--mirror='.length) ?? 'auto'
const version = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version
const isWin = process.platform === 'win32'
// 国内镜像时 llama.cpp 使用的 GitHub 加速代理（与 src/shared/download.ts 中 DEFAULT_MIRRORS.github 的地址一致）
const CHINA_GITHUB_PROXY = 'https://gh-proxy.com/'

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
// 带哈希的精确依赖清单（与开发环境的 uv.lock 完全一致）
const requirements = capture('uv', ['export', '--frozen', '--no-dev', '--extra', 'qwen', '--no-emit-project', '--no-header'], {
  cwd: backendDir
})
writeFileSync(join(build, 'backend', 'requirements.txt'), requirements + '\n')
console.log(`requirements.txt：${requirements.match(/^\S+==/gm).length} 个包`)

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

step('electron-builder：便携目录 + 安装程序')
rmSync(release, { recursive: true, force: true })
run('pnpm', ['exec', 'electron-builder', '--win', '--x64', '--publish', 'never'])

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

step('便携版 zip')
zipDir(join(release, `Audioer-${version}-win-x64-portable.zip`))

// ---------------------------------------------------------------- 3. 离线完整包
if (offline) {
  step(`离线完整包：预装运行环境（下载源：${mirror}）`)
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

  // 内置翻译用的 llama.cpp：用打包好的 Python 调用后端自己的安装逻辑（下载、校验、解压与应用内安装完全相同），
  // 放在 exe 旁的 llama.cpp/；启动后端时主进程经 AUDIOER_LLAMA_CPP_DIR 告知后端（src/main/runtime.ts）
  step('离线完整包：预装 llama.cpp 推理程序')
  const res = join(unpacked, 'resources')
  // 与应用内一致：--mirror=china 时经默认的 GitHub 加速代理下载（auto / official 直连 GitHub）
  const llamaArgs = ['-m', 'audioer_backend.llm', 'install', join(unpacked, 'llama.cpp')]
  if (mirror === 'china') llamaArgs.push('--github-proxy', CHINA_GITHUB_PROXY)
  await new Promise((resolveP, reject) => {
    const child = spawn(join(res, 'python', 'python.exe'), llamaArgs, {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, PYTHONPATH: [runtime, join(res, 'backend', 'src')].join(';'), PYTHONNOUSERSITE: '1', PYTHONUTF8: '1' }
    })
    let last = ''
    child.stdout.on('data', (d) => {
      for (const line of d.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        if (line.startsWith('[progress]')) {
          if (line !== last) process.stdout.write(`\r${line}      `)
          last = line
        } else console.log(`\n${line}`)
      }
    })
    child.on('exit', (code) => (code === 0 ? resolveP() : reject(new Error(`llama.cpp 安装失败（退出码 ${code}）`))))
  })
  zipDir(join(release, `Audioer-${version}-win-x64-offline.zip`))
}

step('完成')
for (const f of [`Audioer-${version}-win-x64-portable.zip`, `Audioer-${version}-win-x64-setup.exe`, `Audioer-${version}-win-x64-offline.zip`]) {
  const p = join(release, f)
  if (existsSync(p)) console.log(`  ${f}  ${sizeMB(p)} MB`)
}
