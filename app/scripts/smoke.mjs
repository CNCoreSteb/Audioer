// End-to-end smoke run of the built Electron app (run `pnpm build` first).
//   node scripts/smoke.mjs <media-dir> <screenshot-dir>
// - Live: feeds the first .wav in <media-dir> as a fake microphone, checks partial/final/translation,
//   opens the floating subtitle window, saves the session as a task.
// - Files: stubs the native open dialog with every media file in <media-dir> and walks the editor.
// Saves screenshots; exits non-zero on renderer errors or failed checks.
import { _electron as electron } from 'playwright-core'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { readdirSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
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
  page.on('console', (m) => m.type() === 'error' && !/ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(`${m.text()} @ ${m.location().url}`))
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

// ---------------- 未保存的实时记录：开始新的转写、关闭窗口之前都要询问 ----------------
const recordButton = win.locator('button.rounded-full.size-14')
const unsavedDialog = win.getByTestId('unsaved-dialog')
const visible = (locator, timeout = 3000) => locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false)
const recordSomething = async () => {
  await recordButton.click()
  await win.locator('p.text-\\[17px\\]').first().waitFor({ timeout: 15000 })
  await win.waitForTimeout(4000)
  await recordButton.click()
  await win.getByRole('button', { name: '保存为任务' }).waitFor({ timeout: 10000 })
}
const closeWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
await recordSomething()
await recordButton.click()
check(await visible(unsavedDialog), 'starting again asks about the unsaved transcript')
await win.waitForTimeout(300)
await shot('04b-unsaved')
await unsavedDialog.getByRole('button', { name: '取消' }).click()
check((await win.locator('p.text-\\[17px\\]').count()) >= 1, 'cancelling keeps the transcript')
await closeWindow()
check(await visible(unsavedDialog.getByText('退出后这些记录会丢失')), 'closing the window asks about the unsaved transcript')
await unsavedDialog.getByRole('button', { name: '取消' }).click()
await win.waitForTimeout(300)
check(await win.getByRole('button', { name: '保存为任务' }).isVisible(), 'cancelling keeps the window open')

// 同一用户配置再次启动：直接退出，不影响正在运行的窗口
const second = spawn(createRequire(import.meta.url)('electron'), ['.', profile.arg], {
  cwd: resolve(import.meta.dirname, '..'),
  env: { ...process.env, AUDIOER_DEMO: '1' },
  stdio: 'ignore'
})
const secondExit = await Promise.race([new Promise((r) => second.once('exit', r)), win.waitForTimeout(10000).then(() => 'timeout')])
if (secondExit === 'timeout') second.kill()
check(secondExit === 0, `second instance exits on its own (${secondExit})`)
check((await app.windows()).length === 1, 'only one window stays open')
await win.getByRole('button', { name: '清空' }).click()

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
// 编辑中滚动列表：正在编辑的行离开可见范围也不能丢掉输入
await win.keyboard.type('未提交的草稿')
const scrollList = (toEnd) =>
  win.locator('textarea').first().evaluate((el, end) => {
    const list = el.closest('.overflow-y-auto')
    list.scrollTop = end ? list.scrollHeight : 0
    return list.scrollHeight - list.clientHeight
  }, toEnd)
const scrollable = await scrollList(true)
await win.waitForTimeout(500)
const rowsAtEnd = await win.locator('p.cursor-text').count()
await scrollList(false)
await win.waitForTimeout(300)
check(scrollable > 1000 && rowsAtEnd > 0, `transcript is long enough to scroll the edited row away (${scrollable}px)`)
check((await win.locator('textarea').first().inputValue()).includes('未提交的草稿'), 'draft survives scrolling away')
await win.keyboard.press('Escape')

// ---------------- Task actions：每个任务可单独重命名 / 翻译 / 改设置重新转写 / 删除 ----------------
const item = (name) => win.locator('aside [role="button"]').filter({ hasText: name })
// 菜单打开的对话框要等菜单退出动画结束后才出现
const appears = (locator) => locator.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)
const openItemMenu = async (name) => {
  await item(name).hover()
  await item(name).getByRole('button').click()
}

// 重命名（侧边栏菜单）
await openItemMenu('interview_en')
await win.getByRole('menuitem', { name: '重命名…' }).click()
const nameInput = win.getByRole('textbox', { name: '名称' })
check((await nameInput.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd))) === 'interview_en', 'rename preselects the base name')
await nameInput.fill('采访（英文）.wav')
await nameInput.press('Enter')
await win.waitForTimeout(300)
check((await item('采访（英文）').count()) === 1, 'task renamed')

// 翻译（编辑器标题栏），翻译中只读，完成后可编辑译文
await win.getByRole('button', { name: '翻译…' }).click()
await win.getByRole('dialog').getByRole('button', { name: '开始翻译' }).click()
await win.waitForFunction(() => document.body.innerText.includes('正在翻译为'), null, { timeout: 5000 })
check((await win.locator('p.cursor-text').count()) === 0, 'editing locked while translating')
await shot('12-translating')
await win.waitForFunction(() => document.body.innerText.includes('译文：'), null, { timeout: 15000 })
check((await win.locator('p.text-primary\\/90').count()) >= 3, 'translations filled in')
await win.locator('p.text-primary\\/90').first().click()
await win.keyboard.press('Control+a')
await win.keyboard.type('手动修改的译文')
await win.keyboard.press('Enter')
await win.waitForTimeout(200)
check(await win.getByText('手动修改的译文').isVisible(), 'translation edited')
await shot('13-translated')

// 改设置重新转写（编辑器“更多操作”菜单）：只影响这个任务，结果与译文被替换
await win.getByRole('button', { name: '更多操作' }).click()
await win.getByRole('menuitem', { name: '重新转写…' }).click()
const optionsDialog = win.getByRole('dialog')
check(await appears(optionsDialog.getByText('失败或取消时会恢复原来的内容')), 'retranscribe warns that failure or cancellation restores the original content')
await optionsDialog.locator('[role="combobox"]').first().click()
await win.getByRole('option', { name: '日本語' }).click()
await optionsDialog.getByRole('button', { name: '开始转写' }).click()
await win.waitForFunction(() => /3\/3 已完成/.test(document.body.innerText), null, { timeout: 60000 })
await win.waitForTimeout(300)
check((await item('采访（英文）').innerText()).includes('日本語'), 'retranscribed with the new language')
check(!(await win.getByText('译文：').isVisible()), 'old translation discarded')

// 转写后自动翻译：选了目标语言的任务转写完成后即用设置中的翻译服务翻译（演示模式由 MockApi 模拟）
await win.getByRole('button', { name: '更多操作' }).click()
await win.getByRole('menuitem', { name: '重新转写…' }).click()
const translateAfter = optionsDialog.getByRole('combobox', { name: '转写后翻译' })
check(await appears(translateAfter), 'options offer translating after transcription')
await translateAfter.click()
check(await win.getByRole('option', { name: '日本語' }).isDisabled(), 'cannot translate into the source language')
await win.getByRole('option', { name: '中文' }).click()
check(await appears(optionsDialog.getByText(/转写完成后自动翻译 · 翻译服务：/)), 'translate-after names the translation service')
await shot('13b-translate-after')
await optionsDialog.getByRole('button', { name: '开始转写' }).click()
await win.waitForFunction(() => document.body.innerText.includes('译文：中文'), null, { timeout: 60000 })
check((await win.locator('p.text-primary\\/90').count()) >= 3, 'translated automatically after transcription')

// 重新转写途中取消：失败恢复机制应保留原来的字幕（这里先改成一句唯一文本，排除碰巧识别出同一句）
const keptText = '取消恢复检查保留句'
await win.locator('p.cursor-text').first().click()
await win.keyboard.press('Control+a')
await win.keyboard.type(keptText)
await win.keyboard.press('Enter')
await win.waitForTimeout(700) // 字幕保存有 600ms 防抖，先让 MockApi 收到这次修改
await win.getByRole('button', { name: '更多操作' }).click()
await win.getByRole('menuitem', { name: '重新转写…' }).click()
await optionsDialog.getByRole('button', { name: '开始转写' }).click()
await win.locator('section').getByRole('button', { name: '取消任务' }).waitFor({ timeout: 10000 })
await win.locator('section').getByRole('button', { name: '取消任务' }).click()
check(await appears(win.locator('section').getByText('已取消重新转写，恢复了原来的字幕')), 'restored cancellation banner shown')
const keptLine = win.locator('p.cursor-text').filter({ hasText: keptText }) // 波形上的片段里也有同样的文字
check(await appears(keptLine), 'original subtitles survive cancelling retranscription')

// 重新转写失败（演示数据：名称含 fail 时模拟失败）：字幕同样恢复，侧边栏也看得出失败过，关闭提示后两处一并消失
const renameItem = async (from, to) => {
  await openItemMenu(from)
  await win.getByRole('menuitem', { name: '重命名…' }).click()
  await nameInput.fill(to)
  await nameInput.press('Enter')
  await win.waitForTimeout(300)
}
await renameItem('采访（英文）', '采访（英文）-fail.wav')
await win.getByRole('button', { name: '更多操作' }).click()
await win.getByRole('menuitem', { name: '重新转写…' }).click()
await optionsDialog.getByRole('button', { name: '开始转写' }).click()
const failedBanner = win.locator('section').getByText('重新转写失败，已恢复原来的字幕')
check(await failedBanner.waitFor({ timeout: 60000 }).then(() => true, () => false), 'failed retranscription is explained')
check(await keptLine.isVisible(), 'original subtitles survive a failed retranscription')
const failedItem = item('采访（英文）').getByText('重新转写失败，已恢复原字幕')
check(await failedItem.isVisible(), 'sidebar shows the failed retranscription')
await shot('13c-restored')
await win.locator('section').getByRole('button', { name: '关闭' }).first().click()
await win.waitForTimeout(200)
check((await failedBanner.count()) === 0 && (await failedItem.count()) === 0, 'closing the notice clears it everywhere')
await renameItem('采访（英文）', '采访（英文）.wav')

// 侧边栏拖动调整宽度（保存到设置），双击恢复默认
const handle = win.getByRole('separator', { name: /拖动调整宽度/ })
const hb = await handle.boundingBox()
await win.mouse.move(hb.x + hb.width / 2, hb.y + 300)
await win.mouse.down()
await win.mouse.move(hb.x + hb.width / 2 + 120, hb.y + 300, { steps: 6 })
await win.mouse.up()
const asideWidth = () => win.locator('aside').first().evaluate((el) => el.getBoundingClientRect().width)
const widened = await asideWidth()
check(widened > 390 && widened < 420, `sidebar resized by dragging (${widened}px)`)
const savedWidth = await win.evaluate(() => JSON.parse(localStorage.getItem('audioer.settings')).state.taskSidebarWidth)
check(savedWidth === Math.round(widened), 'sidebar width saved')
await shot('14-sidebar-wide')
await handle.dblclick()
check((await asideWidth()) === 288, 'double-click restores default width')

// 删除单个任务：确认框，勾选“今日不再提示”后当天直接删除
await openItemMenu('会议录音')
await win.getByRole('menuitem', { name: '删除' }).click()
const delDialog = win.getByRole('dialog')
check(await appears(delDialog.getByText('删除任务？')), 'single delete asks for confirmation')
await shot('15-delete-confirm')
await delDialog.getByRole('switch').click()
await delDialog.getByRole('button', { name: '删除', exact: true }).click()
await win.waitForTimeout(300)
check((await item('会议录音').count()) === 0, 'task deleted after confirmation')
await openItemMenu('live-')
await win.getByRole('menuitem', { name: '删除' }).click()
await win.waitForTimeout(800)
check((await win.getByRole('dialog').count()) === 0 && (await item('live-').count()) === 0, 'skip-today deletes without asking')

// 批量删除：每次都确认
await win.getByRole('button', { name: '清除' }).click()
await win.getByRole('menuitem', { name: /删除全部任务/ }).click()
check(await appears(win.getByRole('dialog').getByText('删除全部 1 个任务？')), 'delete-all asks for confirmation')
await win.getByRole('dialog').getByRole('button', { name: '取消' }).click()
check((await item('采访（英文）').count()) === 1, 'cancel keeps tasks')
await win.getByRole('button', { name: '清除' }).click()
await win.getByRole('menuitem', { name: /删除全部任务/ }).click()
await win.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
await win.waitForTimeout(300)
check((await win.locator('aside [role="button"]').count()) === 0, 'all tasks deleted')

// ---------------- 取消：点击后立即反馈，结束时提示；内置播放器不支持的格式给出明确说明 ----------------
// 再添加两个文件：一个 wav（会先开始处理）和一个应用内无法播放的 .avi（演示模式不读取文件内容）
const fakeAvi = join(outDir, 'clip-not-playable.avi')
await app.evaluate(({ dialog }, paths) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
}, [files.find((f) => f.endsWith('.wav')), fakeAvi])
await win.keyboard.press('Control+o')
// 改动语言但不勾选“记住设置”：只用于这一次，不改动设置中的默认值
const savedDefaults = () => win.evaluate(() => JSON.parse(localStorage.getItem('audioer.settings')).state.defaults)
const defaultsBefore = await savedDefaults()
await win.getByRole('dialog').getByRole('combobox').first().click()
await win.getByRole('option', { name: 'English' }).click()
await win.getByRole('dialog').getByRole('button', { name: /开始转写/ }).click()
await win.waitForTimeout(300)
check(JSON.stringify(await savedDefaults()) === JSON.stringify(defaultsBefore), 'options changed for one task do not become the defaults')
await win.waitForTimeout(500)

await item('clip-not-playable').click()
check(await appears(win.getByText('.avi 格式不能在应用内播放')), 'unplayable format explained in the player')
await openItemMenu('clip-not-playable')
await win.getByRole('menuitem', { name: '取消' }).click()
check(await appears(win.locator('[data-sonner-toast]').filter({ hasText: '已取消“clip-not-playable.avi”' })), 'queued task cancelled with a toast')

const running = win.locator('aside [role="button"]').filter({ hasNotText: 'clip-not-playable' })
await running.click()
// 等它开始处理（编辑器顶部出现取消按钮）
await win.locator('section').getByRole('button', { name: '取消任务' }).waitFor({ timeout: 10000 })
const cancelBtn = win.locator('section').getByRole('button', { name: '取消任务' })
await cancelBtn.click()
// 立即：按钮变为“正在取消…”且禁用，侧边栏同步显示
const cancellingBtn = win.locator('section').getByRole('button', { name: '正在取消…' })
check(await appears(cancellingBtn), 'cancel shows immediate feedback')
check(await cancellingBtn.isDisabled(), 'cancel button disabled while cancelling')
check((await running.innerText()).includes('正在取消'), 'sidebar shows cancelling')
await shot('16-cancelling')
check(await appears(win.getByText('任务已取消')), 'running task stops after cancellation')
check(await appears(win.locator('[data-sonner-toast]').filter({ hasText: /已取消“.+\.wav”/ })), 'cancellation result toast')

await win.getByRole('button', { name: '模型' }).first().click()
await win.waitForTimeout(300)
await shot('09-models')

// ---------------- 添加自己的语音识别模型：识别、修改信息、本地文件夹与仓库、移除 ----------------
const cardNamed = (name) => win.locator('div.bg-card').filter({ has: win.locator('h3', { hasText: name }) })
const addDialog = win.getByTestId('add-model-dialog')
const openAddDialog = () => win.getByRole('button', { name: '添加自己的模型' }).click()
const repoInput = addDialog.getByLabel('从仓库下载')
await app.evaluate(({ dialog }) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['D:\\models\\my-whisper-ja'] })
})
await openAddDialog()
check(await addDialog.getByRole('button', { name: '添加', exact: true }).isDisabled(), 'nothing to add before a model is checked')
await repoInput.fill('someone/whisper-lora')
await addDialog.getByRole('button', { name: '识别' }).click()
check(await appears(addDialog.getByText(/这是 LoRA 适配器/)), 'unusable model explained')
await addDialog.getByRole('button', { name: '选择…' }).click()
check(await appears(addDialog.getByText(/faster-whisper 格式）/)), 'local folder recognised')
check(!(await addDialog.getByText(/这是 LoRA 适配器/).isVisible()), 'previous error cleared')
await addDialog.getByLabel('名称').fill('我的日语模型')
await addDialog.getByRole('button', { name: '中文' }).click()
await addDialog.getByRole('button', { name: 'English' }).click()
await shot('09b-add-model')
await addDialog.getByRole('button', { name: '添加', exact: true }).click()
const ownCard = cardNamed('我的日语模型')
check(await appears(ownCard.getByText('已安装')), 'local model added')
check((await ownCard.innerText()).includes('D:\\models\\my-whisper-ja'), 'local model shows its folder')
await win.getByRole('button', { name: 'English', exact: true }).click()
check((await ownCard.count()) === 0, 'edited languages are used by the filter')
await win.getByRole('button', { name: '全部', exact: true }).click()

await openAddDialog()
check((await repoInput.inputValue()) === '' && !(await win.getByTestId('add-model-result').isVisible()), 'dialog starts empty again')
await repoInput.fill('openai/whisper-hf-test')
await repoInput.press('Enter')
check(await appears(addDialog.getByText(/添加后会自动：下载模型（.+）、转换格式/)), 'steps after adding are listed')
await addDialog.getByRole('button', { name: '添加', exact: true }).click()
const repoCard = cardNamed('whisper-hf-test')
await repoCard.getByRole('button', { name: '取消' }).click()
check(await appears(repoCard.getByRole('button', { name: '下载', exact: true })), 'cancelled download can be resumed')
await shot('09c-own-models')
check((await repoCard.getByRole('button', { name: '移除' }).count()) === 0, 'model downloaded from a repository is deleted, not just unlisted')
await repoCard.getByRole('button', { name: '删除', exact: true }).click()

// ---------------- 接入外部语音识别服务：测试连接、去向提示、编辑、加密保存 API Key、移除 ----------------
const remoteDialog = win.getByTestId('remote-service-dialog')
const readSecrets = async () => JSON.parse(await readFile(join(profile.dir, 'secrets.json'), 'utf8').catch(() => '{}'))
/** 等待条件成立（最多 3 秒） */
const until = async (test) => {
  for (let i = 0; i < 30; i++) {
    if (await test()) return true
    await win.waitForTimeout(100)
  }
  return false
}
await win.getByRole('button', { name: '接入外部服务' }).click()
check(await remoteDialog.getByRole('button', { name: '测试连接' }).isDisabled(), 'service needs an address and a model name')
await remoteDialog.getByLabel('接口地址').fill('http://127.0.0.1:8000/v1')
await remoteDialog.getByLabel('模型名').fill('sense-voice')
const partialsSwitch = remoteDialog.getByRole('switch')
check(
  (await partialsSwitch.isChecked()) && !(await win.getByTestId('remote-privacy').isVisible()),
  'local service: live partials on, no privacy notice'
)
await remoteDialog.getByLabel('接口地址').fill('https://bad.example.com/v1')
check(!(await partialsSwitch.isChecked()), 'metered cloud service: live partials off by default')
check((await win.getByTestId('remote-privacy').innerText()).includes('录音会发送到 bad.example.com'), 'tells where the audio is sent')
await remoteDialog.getByRole('button', { name: '测试连接' }).click()
check(await appears(remoteDialog.getByRole('alert')), 'connection failure is explained')
await remoteDialog.getByLabel('接口地址').fill('https://asr.example.com/v1')
check(!(await remoteDialog.getByRole('alert').isVisible()), 'editing the address clears the old result')
await remoteDialog.getByLabel('模型名').fill('demo-transcribe')
await remoteDialog.getByLabel('名称').fill('我的云端识别')
await remoteDialog.getByLabel('API Key').fill('sk-smoke-test')
await remoteDialog.getByRole('button', { name: '测试连接' }).click()
check(await appears(remoteDialog.getByText(/不提供时间戳/)), 'missing timestamps are pointed out')
await shot('09d-remote-service')
await remoteDialog.getByRole('button', { name: '添加', exact: true }).click()
const serviceCard = cardNamed('我的云端识别')
check(await appears(serviceCard.getByText('可以使用')), 'service added')
const savedKeys = Object.entries(await readSecrets()).filter(([k]) => k.startsWith('asr.custom-'))
check(savedKeys.length === 1 && !savedKeys[0][1].includes('sk-smoke-test'), 'API key stored encrypted')
await shot('09e-remote-card')
await serviceCard.getByRole('button', { name: '编辑' }).click()
check(await remoteDialog.getByLabel('接口地址').isDisabled(), 'address of an added service is fixed')
check((await remoteDialog.getByLabel('API Key').getAttribute('placeholder')).includes('已保存'), 'saved key is indicated, not shown')
await remoteDialog.getByLabel('名称').fill('云端识别 2')
await remoteDialog.getByRole('button', { name: '保存' }).click()
check(await appears(cardNamed('云端识别 2').getByText('可以使用')), 'service renamed')
await cardNamed('云端识别 2').getByRole('button', { name: '移除' }).click()
check(await until(async () => (await cardNamed('云端识别 2').count()) === 0), 'service removed')
check(await until(async () => !Object.keys(await readSecrets()).some((k) => k.startsWith('asr.'))), 'its API key is deleted too')

// 在实时转写中选用自己的模型，移除后恢复为自动选择
await win.getByRole('button', { name: '实时' }).first().click()
const liveModel = win.getByRole('combobox').filter({ hasText: '自动选择' })
await liveModel.first().click()
await win.getByRole('option', { name: '我的日语模型' }).click()
check(await appears(win.getByRole('combobox').filter({ hasText: '我的日语模型' })), 'own model can be chosen for live transcription')
await win.getByRole('button', { name: '模型' }).first().click()
await ownCard.getByRole('button', { name: '移除' }).click()
await ownCard.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
check((await ownCard.count()) === 0 && (await repoCard.count()) === 0, 'own models removed from the list')
await win.getByRole('button', { name: '实时' }).first().click()
check(!(await win.getByRole('combobox').filter({ hasText: '我的日语模型' }).isVisible()), 'removed model no longer selected')
check(await appears(liveModel.first()), 'live transcription falls back to automatic choice')
await win.getByRole('button', { name: '模型' }).first().click()

// ---------------- 翻译模型：下载精选模型时自动安装推理程序、导入 GGUF、设为翻译模型、加载、开放给其他程序 ----------------
const waitFor = (locator, timeout) => locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false)
await win.getByRole('button', { name: '翻译模型', exact: true }).click()
const runtimeCard = win.getByTestId('llm-runtime-card')
const modelCard = (name) => win.locator('div.bg-card').filter({ has: win.locator('h3', { hasText: name }) })
check(await appears(runtimeCard.getByRole('button', { name: '安装' })), 'llama.cpp runtime not installed at first')
check(!(await win.getByText('Qwen3-ASR 1.7B').isVisible()), 'translation tab lists only translation models')
const card2b = modelCard('Index-Translate 2B')
check(await appears(card2b.getByText('按显存推荐')), 'small model recommended without GPU info')
await card2b.getByRole('button', { name: '下载', exact: true }).click()
check(await waitFor(runtimeCard.getByText(/已安装 · b13098/), 10_000), 'runtime installed along with the model download')
check(await waitFor(card2b.getByText('当前翻译模型'), 15_000), 'downloaded model becomes the translation model')

await app.evaluate(({ dialog }) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['D:\\models\\Index-Translate-9B.Q8_0.gguf'] })
})
await win.getByRole('button', { name: '导入 GGUF' }).click()
const importedCard = win.locator('div.bg-card').filter({ has: win.getByText('本地导入', { exact: true }) })
check(await appears(importedCard), 'gguf imported')
const importedText = (await importedCard.innerText().catch(() => '')) || ''
check(importedText.includes('Q8_0') && importedText.includes('专用优化'), 'imported gguf: quantization and profile detected')
await importedCard.getByRole('button', { name: '用于翻译' }).click()
check(await appears(importedCard.getByText('当前翻译模型')), 'imported model selected for translation')
await runtimeCard.getByRole('button', { name: '加载' }).click()
check(await waitFor(runtimeCard.getByText('运行中 · Index-Translate-9B'), 5000), 'server loads the selected model')
await shot('17-translation-models')

await win.getByRole('button', { name: '设置' }).first().click()
check(await appears(win.getByRole('combobox').filter({ hasText: 'Index-Translate-9B' })), 'settings shows the built-in translation model')
await win.getByPlaceholder(/千问 = Qwen/).fill('千问 = Qwen\n只有原文')
check(await appears(win.getByText('第 2 行格式不对')), 'glossary flags malformed lines')
await win.getByText('允许其他程序使用', { exact: true }).click()
await win.waitForTimeout(300)
const readonlyValues = await win.locator('input[readonly]').evaluateAll((els) => els.map((e) => e.value))
check(readonlyValues.includes('http://127.0.0.1:8766/v1'), 'exposed server shows its base URL')
check(readonlyValues.some((v) => v.startsWith('demo-key-')), 'exposed server shows its API key')
await win.getByText('允许其他程序使用', { exact: true }).scrollIntoViewIfNeeded()
await shot('18-settings-llm')

// 移除正在使用的导入模型：服务停止、卡片消失、改用另一个已安装的翻译模型
await win.getByRole('button', { name: '模型' }).first().click()
await importedCard.getByRole('button', { name: '移除' }).click()
check(await waitFor(runtimeCard.getByText(/未运行/), 3000), 'removing the model in use stops the server')
check((await importedCard.count()) === 0, 'imported model removed from the list')
check(await appears(card2b.getByText('当前翻译模型')), 'falls back to the other installed translation model')

// ---------------- 全局下载源：一键切换直连 / 国内镜像，国内镜像下各类资源单独选择 ----------------
await win.getByRole('button', { name: '设置' }).first().click()
const modeGroup = win.getByTestId('download-mode')
const mirrorChoices = win.getByTestId('mirror-choices')
// 测试配置的界面语言为中文：新安装默认使用国内镜像
check(await appears(mirrorChoices), 'zh-CN defaults to China mirrors with per-category choices')
check((await mirrorChoices.getByRole('combobox').count()) === 4, 'mirror choices for model / PyPI / PyTorch / GitHub')
await modeGroup.getByRole('radio', { name: /直连/ }).click()
check(!(await mirrorChoices.isVisible()), 'direct mode hides the mirror choices')
await modeGroup.getByRole('radio', { name: /国内镜像/ }).click()
check(await appears(mirrorChoices), 'one click switches back to mirrors')
await win.getByTestId('mirror-github').click()
await win.getByRole('option', { name: /自定义/ }).click()
const customProxy = win.getByTestId('github-custom')
await customProxy.fill('gh.example.com')
check((await customProxy.getAttribute('aria-invalid')) === 'true', 'invalid custom GitHub proxy is flagged')
await customProxy.fill('https://gh.example.com')
await customProxy.press('Enter')
check((await customProxy.inputValue()) === 'https://gh.example.com/', 'custom GitHub proxy normalized with a trailing slash')
const savedDownload = await win.evaluate(() => JSON.parse(localStorage.getItem('audioer.settings') ?? '{}').state?.download)
check(
  savedDownload?.mode === 'mirror' && savedDownload.github === 'custom' && savedDownload.githubCustom === 'https://gh.example.com/',
  'download source settings persisted'
)
await mirrorChoices.scrollIntoViewIfNeeded()
await win.waitForTimeout(300) // 等下拉框的关闭动画结束
await shot('19-settings-download')

await win.getByRole('button', { name: '深色' }).click()
await win.waitForTimeout(300)
await shot('10-settings-dark')

await win.getByRole('button', { name: '实时' }).first().click()
await win.waitForTimeout(300)
await shot('11-live-dark')

// 关闭窗口时选择不保存：应用正常退出。此时正在输入的字幕（还没离开输入框）要先提交
await recordSomething()
await win.getByRole('button', { name: '保存为任务' }).click()
await win.locator('p.cursor-text').first().waitFor({ timeout: 10000 })
await win.getByRole('button', { name: '实时' }).first().click()
await recordSomething()
await win.getByRole('button', { name: '转写' }).first().click()
await win.locator('p.cursor-text').first().click()
const typing = win.locator('[data-segment-editor] textarea')
await typing.waitFor({ timeout: 5000 })
await typing.press('End')
await typing.pressSequentially('【没有离开输入框】')
await closeWindow()
await visible(unsavedDialog)
check((await typing.count()) === 0 && (await win.getByText('【没有离开输入框】').count()) > 0, 'text being typed is committed before closing')
await unsavedDialog.getByRole('button', { name: '取消' }).click()
await win.waitForTimeout(300)
const exited = app.waitForEvent('close', { timeout: 10000 }).then(() => true, () => false)
await closeWindow()
// 点击后窗口随即关闭，Playwright 可能来不及确认点击完成：以应用是否退出为准
await unsavedDialog.getByRole('button', { name: '不保存，直接退出' }).click().catch(() => {})
check(await exited, 'app exits after discarding the transcript')
if (!(await exited)) await app.close()
profile.cleanup()
if (errors.length) {
  console.error('Errors:\n' + errors.join('\n'))
  process.exit(1)
}
console.log('OK')
