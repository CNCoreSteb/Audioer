// 测试用的独立 Electron 用户配置：测试脚本绝不能读写用户真实的设置、任务与模型。
// --user-data-dir 让 Electron 把 localStorage、audioer-config.json 等放到临时目录；
// 同时在配置中指定数据目录，使后端的模型 / 任务 / 录音也落在测试目录里。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * @param {{ dataDir?: string }} [opts] dataDir 不传时使用应用的默认数据目录规则（仅打包测试使用：默认在解压目录内）
 */
export function makeTestProfile(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'audioer-test-profile-'))
  const config = { port: 8765, instance: `test-${Date.now()}` }
  if (opts.dataDir) config.dataDir = opts.dataDir
  writeFileSync(join(dir, 'audioer-config.json'), JSON.stringify(config, null, 2))
  return {
    dir,
    arg: `--user-data-dir=${dir}`,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}
