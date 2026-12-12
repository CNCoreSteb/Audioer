// 应用更新的端到端检查（先 pnpm build）：
//   node scripts/smoke-update.mjs <截图目录>
// 用本地 HTTP 服务模拟 GitHub Release（AUDIOER_UPDATE_FEED 指向它），开发环境下用 AUDIOER_UPDATE_MODE 模拟安装版 / 便携版，
// 以演示模式运行（不启动后端），依次检查：
// 1. 安装版、开启自动检查：启动后自动弹出新版本对话框（版本号、当前版本、发布日期、安装程序大小、更新说明都已显示，
//    更新说明不含下载说明与 New Contributors）→ 以后再说（不再自动弹出）→ 设置页显示新版本 → 手动检查重新弹出 →
//    手动更新打开 Release 页面 → 自动更新：下载进度、校验通过、等待安装 → 稍后安装，设置页显示“安装更新”
// 2. 上次更新成功的提示；校验值不符时下载失败、不留下文件
// 3. 上次更新没有完成的提示；便携版只能手动更新
// 4. 已是最新版本
// 不点击“立即安装”（会弹出管理员确认并运行安装程序）；安装流程由 src/main/__tests__/updater.test.ts 覆盖。
// 每次启动都使用独立的临时用户配置（scripts/test-profile.mjs），不读写用户真实的设置与数据。
import { _electron as electron } from 'playwright-core'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { makeTestProfile } from './test-profile.mjs'

const [outArg] = process.argv.slice(2)
if (!outArg) {
  console.error('usage: node scripts/smoke-update.mjs <screenshot-dir>')
  process.exit(2)
}
const outDir = resolve(outArg)
mkdirSync(outDir, { recursive: true })
const appDir = resolve(import.meta.dirname, '..')
const current = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version
const NEXT = '9.9.9'
const INSTALLER = `Audioer-${NEXT}-win-x64-lite-setup.exe`
// 4 MB 的假安装程序，分块慢慢发送，便于看到下载进度
const PAYLOAD = Buffer.alloc(4 << 20, 7)
const sha = (b) => createHash('sha256').update(b).digest('hex')

// 与 release.yml 生成的正文结构一致
const BODY = `## 下载哪个？

| 文件 | 说明 |
|---|---|
| \`*-lite-setup.exe\` | **精简安装版** |

## What's Changed
* feat(app): 应用内检查与自动更新 by @CNCoreSteb in https://github.com/CNCoreSteb/Audioer/pull/7
* fix(editor): 修复一个问题 by @CNCoreSteb in https://github.com/CNCoreSteb/Audioer/pull/8

## New Contributors
* @someone made their first contribution in https://github.com/CNCoreSteb/Audioer/pull/9

**Full Changelog**: https://github.com/CNCoreSteb/Audioer/compare/v${current}...v${NEXT}`

/** latest：已是最新；badsum：校验值不符 */
let scenario = 'normal'
const server = createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`
  if (req.url === '/releases/latest') {
    const tag = scenario === 'latest' ? `v${current}` : `v${NEXT}`
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        tag_name: tag,
        name: `Audioer ${tag}`,
        body: BODY,
        draft: false,
        prerelease: false,
        published_at: '2026-12-20T08:00:00Z',
        html_url: `https://github.com/CNCoreSteb/Audioer/releases/tag/${tag}`,
        assets: [
          { name: INSTALLER, size: PAYLOAD.length, browser_download_url: `${base}/download/${INSTALLER}` },
          { name: 'SHA256SUMS.txt', size: 200, browser_download_url: `${base}/download/SHA256SUMS.txt` }
        ]
      })
    )
  } else if (req.url === '/download/SHA256SUMS.txt') {
    res.end(`${scenario === 'badsum' ? '0'.repeat(64) : sha(PAYLOAD)}  ${INSTALLER}\n`)
  } else if (req.url === `/download/${INSTALLER}`) {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length, 'Content-Type': 'application/octet-stream' })
    let offset = 0
    const step = 256 << 10
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer)
      res.write(PAYLOAD.subarray(offset, offset + step))
      offset += step
      if (offset >= PAYLOAD.length) {
        clearInterval(timer)
        res.end()
      }
    }, 120)
  } else {
    res.statusCode = 404
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const feed = `http://127.0.0.1:${server.address().port}/releases/latest`

const errors = []
const check = (cond, msg) => {
  if (!cond) {
    errors.push('CHECK FAILED: ' + msg)
    console.error('✗', msg)
  } else console.log('✓', msg)
}

/** 启动一次应用；pending：预先写入“已启动安装程序”的记录（模拟安装程序运行后重新打开） */
async function launch({ mode, autoCheck = false, pending } = {}) {
  const profile = makeTestProfile({ dataDir: join(outDir, 'data'), autoCheckUpdates: autoCheck })
  if (pending) writeFileSync(join(profile.dir, 'update-pending.json'), JSON.stringify({ version: pending, from: '0.0.1', at: 0 }))
  const app = await electron.launch({
    cwd: appDir,
    env: { ...process.env, AUDIOER_DEMO: '1', AUDIOER_UPDATE_FEED: feed, AUDIOER_UPDATE_MODE: mode },
    args: ['.', profile.arg, '--lang=zh-CN']
  })
  // 记录“打开下载页”而不真的打开浏览器
  await app.evaluate(({ shell }) => {
    globalThis.__opened = []
    shell.openExternal = async (url) => void globalThis.__opened.push(url)
  })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && !/ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(m.text()))
  await win.waitForSelector('text=Audioer')
  const shot = async (name) => {
    await win.screenshot({ path: join(outDir, `${name}.png`) })
    console.log('screenshot', name)
  }
  const close = async () => {
    await app.close()
    profile.cleanup()
  }
  return { app, win, profile, shot, close }
}

const dialog = (win) => win.getByTestId('update-dialog')
const openSettings = async (win) => {
  await win.getByRole('button', { name: '设置' }).first().click()
  await win.getByTestId('update-settings').scrollIntoViewIfNeeded()
}
const manualCheck = async (win) => {
  await openSettings(win)
  await win.getByRole('button', { name: '检查更新' }).click()
}

try {
  // ---------- 1. 安装版：自动检查 → 提示 → 以后再说 → 手动检查 → 手动更新 → 自动更新（下载、校验）→ 稍后安装 ----------
  {
    const { app, win, profile, shot, close } = await launch({ mode: 'installer', autoCheck: true })
    await dialog(win).waitFor({ timeout: 30000 })
    const text = await dialog(win).innerText()
    check(text.includes(`Audioer ${NEXT} 已发布`), 'auto check prompts with the new version')
    check(text.includes(`当前版本 ${current}`) && /发布于/.test(text) && text.includes('安装程序 4 MB'), 'dialog shows current version, release date and installer size')
    check(text.includes('应用内检查与自动更新') && text.includes('#7') && text.includes('Full Changelog'), 'release notes are shown, PR links shortened')
    check(!text.includes('精简安装版') && !text.includes('first contribution') && !text.includes('by @'), 'download guide and new contributors are hidden')
    check(
      (await dialog(win).getByRole('button', { name: '自动更新' }).isVisible()) && (await dialog(win).getByRole('button', { name: '手动更新' }).isVisible()),
      'installer build offers automatic and manual update'
    )
    await shot('u01-prompt')

    await dialog(win).getByRole('button', { name: '以后再说' }).click()
    await dialog(win).waitFor({ state: 'hidden' })
    await openSettings(win)
    check(await win.getByText(`发现新版本 ${NEXT}`).isVisible(), 'settings show the available version after "later"')
    check(!(await dialog(win).isVisible()), '"later" does not prompt again')
    await shot('u02-settings')

    await win.getByRole('button', { name: '检查更新' }).click()
    await dialog(win).waitFor({ timeout: 15000 })
    check(true, 'manual check opens the dialog again')
    await dialog(win).getByRole('button', { name: '手动更新' }).click()
    await win.waitForTimeout(300)
    const opened = await app.evaluate(() => globalThis.__opened)
    check(opened.length === 1 && opened[0] === `https://github.com/CNCoreSteb/Audioer/releases/tag/v${NEXT}`, `manual update opens the release page (${opened})`)

    await dialog(win).getByRole('button', { name: '自动更新' }).click()
    await win.getByTestId('update-progress').waitFor({ timeout: 10000 })
    await win.waitForFunction(() => /正在下载安装程序 [1-9]/.test(document.body.innerText), null, { timeout: 10000 })
    check(true, 'download progress is shown')
    await shot('u03-downloading')
    await dialog(win).getByRole('button', { name: '立即安装并重启' }).waitFor({ timeout: 30000 })
    const file = join(profile.dir, 'updates', INSTALLER)
    check(existsSync(file) && sha(readFileSync(file)) === sha(PAYLOAD), 'installer is downloaded to userData/updates and verified')
    check(await win.getByText('安装程序已下载并通过校验').isVisible(), 'dialog waits for confirmation before installing')
    await shot('u04-downloaded')

    await dialog(win).getByRole('button', { name: '稍后安装' }).click()
    await dialog(win).waitFor({ state: 'hidden' })
    check(await win.getByText(`新版本 ${NEXT} 已下载，等待安装`).isVisible(), 'settings show the downloaded update')
    await win.getByRole('button', { name: '安装更新' }).click()
    await dialog(win).waitFor()
    check(await dialog(win).getByRole('button', { name: '立即安装并重启' }).isVisible(), '"install update" reopens the confirmation')
    await shot('u05-settings-downloaded')
    await close()
  }

  // ---------- 2. 上次更新成功；校验值不符 ----------
  {
    scenario = 'badsum'
    const { win, profile, shot, close } = await launch({ mode: 'installer', pending: current })
    await win.getByText(`已更新到 ${current}`).waitFor({ timeout: 10000 })
    check(true, 'shows "updated" after the installer reopened the new version')
    check(!existsSync(join(profile.dir, 'update-pending.json')), 'pending record is consumed')
    await manualCheck(win)
    await dialog(win).waitFor({ timeout: 15000 })
    await dialog(win).getByRole('button', { name: '自动更新' }).click()
    await win.getByTestId('update-error').waitFor({ timeout: 30000 })
    const err = await win.getByTestId('update-error').innerText()
    check(err.includes('下载更新失败') && err.includes('SHA-256'), 'checksum mismatch is reported')
    check(!existsSync(join(profile.dir, 'updates', INSTALLER)) && !existsSync(join(profile.dir, 'updates', `${INSTALLER}.partial`)), 'mismatched download is removed')
    check(await dialog(win).getByRole('button', { name: '重试' }).isVisible(), 'download can be retried')
    await shot('u06-checksum-error')
    await close()
  }

  // ---------- 3. 上次更新没有完成；便携版 ----------
  {
    scenario = 'normal'
    const { app, win, shot, close } = await launch({ mode: 'portable', pending: NEXT })
    await win.getByText(`更新到 ${NEXT} 没有完成`).waitFor({ timeout: 10000 })
    check(true, 'shows "update did not finish" when the old version is still running')
    await shot('u07-update-failed')
    await manualCheck(win)
    await dialog(win).waitFor({ timeout: 15000 })
    const text = await dialog(win).innerText()
    check(text.includes('便携版不能自动更新') && !(await dialog(win).getByRole('button', { name: '自动更新' }).isVisible()), 'portable build only offers manual update')
    check(!text.includes('安装程序 4 MB'), 'portable dialog does not show the installer size')
    await shot('u08-portable')
    await dialog(win).getByRole('button', { name: '手动更新' }).click()
    await win.waitForTimeout(300)
    check((await app.evaluate(() => globalThis.__opened)).length === 1, 'portable manual update opens the release page')
    await close()
  }

  // ---------- 4. 已是最新版本 ----------
  {
    scenario = 'latest'
    const { win, shot, close } = await launch({ mode: 'installer' })
    await manualCheck(win)
    await win.getByText('已是最新版本').waitFor({ timeout: 15000 })
    check(!(await dialog(win).isVisible()), 'no dialog when already on the latest version')
    await shot('u09-latest')
    await close()
  }
} catch (err) {
  errors.push(String(err?.stack ?? err))
  console.error(err)
} finally {
  server.close()
}

if (errors.length) {
  console.error('\nFAILED:\n' + errors.join('\n'))
  process.exit(1)
}
console.log('\nupdate smoke OK')
