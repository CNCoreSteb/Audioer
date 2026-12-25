import { describe, expect, it, vi } from 'vitest'
import { splitRequirements } from '../runtime'

// 每行末尾的反斜杠是 requirements 格式的续行符（BS = 单个反斜杠）
const BS = String.fromCharCode(92)
const SAMPLE = [
  '# 由 uv export 生成',
  `accelerate==1.12.0 ${BS}`,
  '    --hash=sha256:aaa',
  '    # via qwen-asr',
  `torch==2.14.1+cu126 ${BS}`,
  `    --hash=sha256:t1 ${BS}`,
  '    --hash=sha256:t2',
  '    # via',
  '    #   audioer-backend',
  `torchaudio-not-torch==1.0 ${BS}`,
  '    --hash=sha256:x',
  `zipp==3.0 ; sys_platform == 'win32' ${BS}`,
  '    --hash=sha256:z',
  ''
].join('\n')

describe('splitRequirements', () => {
  it('moves only the torch block (with its hashes) into the torch file', () => {
    const { torch, rest } = splitRequirements(SAMPLE)
    expect(torch).toBe(`torch==2.14.1+cu126 ${BS}\n    --hash=sha256:t1 ${BS}\n    --hash=sha256:t2\n`)
    expect(rest).toContain(`accelerate==1.12.0 ${BS}\n    --hash=sha256:aaa`)
    expect(rest).toContain('torchaudio-not-torch==1.0')
    expect(rest).toContain(`zipp==3.0 ; sys_platform == 'win32' ${BS}\n    --hash=sha256:z`)
    expect(rest).not.toMatch(/^torch==/m)
    expect(rest).not.toContain('# via') // 注释行被丢弃
  })

  it('works with the real exported lock file', async () => {
    const { execFileSync } = await import('node:child_process')
    const text = execFileSync('uv', ['export', '--frozen', '--no-dev', '--extra', 'qwen', '--no-emit-project'], {
      cwd: '../backend',
      encoding: 'utf8'
    })
    const { torch, rest } = splitRequirements(text)
    expect(torch.match(/^torch==/gm)).toHaveLength(1)
    const count = (s: string): number => (s.match(/^[A-Za-z0-9_.-]+==/gm) ?? []).length
    expect(count(torch) + count(rest)).toBe(count(text))
  })
})

describe('removeCache', () => {
  it('leaves a busy folder behind instead of failing the finished installation', async () => {
    const { mkdtempSync, existsSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { spawn } = await import('node:child_process')
    const { once } = await import('node:events')
    const { removeCache } = await import('../runtime')
    const dir = mkdtempSync(join(tmpdir(), 'audioer-cache-'))
    // 以它为工作目录的进程使 Windows 拒绝删除，等同于杀毒软件占用
    const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: dir })
    await once(holder.stdout, 'data')
    const log: string[] = []
    try {
      expect(() => removeCache(dir, (l) => log.push(l))).not.toThrow()
      if (process.platform === 'win32') {
        expect(existsSync(dir)).toBe(true)
        expect(log.join()).toContain(dir)
      }
    } finally {
      holder.kill()
      await once(holder, 'exit')
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

describe('quitting during an installation', () => {
  it('stops uv, which would otherwise keep writing the runtime after the app is gone', async () => {
    const { BackendManager } = await import('../backend')
    const cancel = vi.fn()
    // 构造函数要读 Electron 的配置目录，这里只需要 stopSync 本身
    BackendManager.prototype.stopSync.call({ installer: { cancel }, child: null } as unknown as InstanceType<typeof BackendManager>)
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('backendCommand', () => {
  it('passes the runtime dir, uv, component lists and a pre-installed llama.cpp to the backend', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { backendCommand } = await import('../runtime')
    const dir = mkdtempSync(join(tmpdir(), 'audioer-pkg-'))
    const saved = { execPath: process.execPath, resourcesPath: (process as { resourcesPath?: string }).resourcesPath }
    // 模拟打包后的目录结构：<dir>/Audioer.exe、<dir>/resources、<dir>/llama.cpp/llama-server.exe
    process.execPath = join(dir, 'Audioer.exe')
    ;(process as { resourcesPath?: string }).resourcesPath = join(dir, 'resources')
    try {
      const env = backendCommand('rt').env
      // 运行组件由后端用附带的 uv 安装到同一 runtime 目录
      expect(env.AUDIOER_RUNTIME_DIR).toBe('rt')
      expect(env.AUDIOER_UV).toBe(join(dir, 'resources', 'uv', 'uv.exe'))
      expect(env.AUDIOER_COMPONENTS_DIR).toBe(join(dir, 'resources', 'backend', 'components'))
      expect(env.AUDIOER_LLAMA_CPP_DIR).toBeUndefined()
      mkdirSync(join(dir, 'llama.cpp'))
      writeFileSync(join(dir, 'llama.cpp', 'llama-server.exe'), '')
      expect(backendCommand('rt').env.AUDIOER_LLAMA_CPP_DIR).toBe(join(dir, 'llama.cpp'))
    } finally {
      process.execPath = saved.execPath
      ;(process as { resourcesPath?: string }).resourcesPath = saved.resourcesPath
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
