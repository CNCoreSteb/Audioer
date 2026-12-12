// 测试用的独立 Electron 用户配置：测试脚本绝不能读写用户真实的设置、任务与模型。
// --user-data-dir 让 Electron 把 localStorage、audioer-config.json 等放到临时目录；
// 同时在配置中指定数据目录，使后端的模型 / 任务 / 录音也落在测试目录里。
// 默认关闭自动检查更新：测试不访问真实的 GitHub，也不会被新版本对话框打断（更新流程见 smoke-update.mjs）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * @param {{ dataDir?: string, port?: number, autoCheckUpdates?: boolean }} [opts]
 *   dataDir 不传时使用应用的默认数据目录规则（仅打包测试使用：默认在解压目录内）；
 *   port 为后端端口，默认 8765。用户自己的后端可能正在 8765 上运行，此时应用会复用它（读到用户的任务），
 *   启动真实后端的测试应换一个端口；autoCheckUpdates 默认 false
 */
export function makeTestProfile(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'audioer-test-profile-'))
  const config = { port: opts.port ?? 8765, instance: `test-${Date.now()}`, autoCheckUpdates: opts.autoCheckUpdates ?? false }
  if (opts.dataDir) config.dataDir = opts.dataDir
  writeFileSync(join(dir, 'audioer-config.json'), JSON.stringify(config, null, 2))
  return {
    dir,
    arg: `--user-data-dir=${dir}`,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}
