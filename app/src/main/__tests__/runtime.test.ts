import { describe, expect, it } from 'vitest'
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
