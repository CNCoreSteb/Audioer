import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  componentMarker,
  fileHash,
  inspectRuntimes,
  normalizeName,
  parseRequirements,
  planUpdate,
  RUNTIME_MARKER,
  UPDATING_FLAG
} from '../runtime-update'

// 每行末尾的反斜杠是 requirements 格式的续行符（BS = 单个反斜杠）
const BS = String.fromCharCode(92)

describe('parseRequirements', () => {
  it('parses name, version and the whole block, dropping comments', () => {
    const reqs = parseRequirements(
      [
        '# 由 uv export 生成',
        `Annotated_Doc==0.0.5 ${BS}`,
        `    --hash=sha256:aaa ${BS}`,
        '    --hash=sha256:bbb',
        '    # via fastapi',
        `torch==2.14.1+CU126 ${BS}`,
        '    --hash=sha256:t1',
        `colorama==0.4.6 ; sys_platform == 'win32' ${BS}`,
        '    --hash=sha256:c',
        ''
      ].join('\n')
    )
    expect(reqs.map((r) => [r.name, r.version])).toEqual([
      ['annotated-doc', '0.0.5'],
      ['torch', '2.14.1+cu126'],
      ['colorama', '0.4.6']
    ])
    expect(reqs[0].block).toBe(`Annotated_Doc==0.0.5 ${BS}\n    --hash=sha256:aaa ${BS}\n    --hash=sha256:bbb`)
    expect(reqs[2].block).toContain("; sys_platform == 'win32'")
  })

  it('normalizes names like PEP 503', () => {
    expect(normalizeName('Foo_Bar.baz')).toBe('foo-bar-baz')
    expect(normalizeName('PyYAML')).toBe('pyyaml')
  })
})

describe('planUpdate', () => {
  it('installs new and changed packages and removes the ones no longer wanted', () => {
    const wanted = parseRequirements(['six==1.17.0', 'idna==3.7', 'new-pkg==1.0', 'torch==2.15.0+cu126'].join('\n'))
    const plan = planUpdate(
      [
        { name: 'six', version: '1.16.0' },
        { name: 'IDNA', version: '3.7' },
        { name: 'old_pkg', version: '2.0' },
        { name: 'torch', version: '2.14.1+cu126' }
      ],
      wanted
    )
    expect(plan.install.map((r) => r.name)).toEqual(['six', 'new-pkg', 'torch'])
    expect(plan.remove).toEqual(['old-pkg'])
  })

  it('has nothing to do when everything matches', () => {
    const plan = planUpdate([{ name: 'six', version: '1.17.0' }], parseRequirements('six==1.17.0'))
    expect(plan).toEqual({ install: [], remove: [] })
  })
})

describe('inspectRuntimes', () => {
  let root: string
  let requirements: string
  let componentsDir: string
  let exeRuntime: string
  let dataRuntime: string

  /** 写一个运行环境目录：标记文件记录的基础清单哈希、装过的组件及其清单哈希 */
  const writeRuntime = (dir: string, baseHash: string, components: Record<string, string> = {}): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, RUNTIME_MARKER), JSON.stringify({ requirements: baseHash }))
    for (const [id, hash] of Object.entries(components)) {
      writeFileSync(join(dir, componentMarker(id)), JSON.stringify({ requirements: hash }))
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'audioer-rt-'))
    requirements = join(root, 'requirements.txt')
    writeFileSync(requirements, 'six==1.17.0\n')
    componentsDir = join(root, 'components')
    mkdirSync(componentsDir)
    writeFileSync(join(componentsDir, 'qwen.txt'), 'qwen-asr==0.1\n')
    exeRuntime = join(root, 'exe', 'runtime')
    dataRuntime = join(root, 'data', 'runtime')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const inspect = (): ReturnType<typeof inspectRuntimes> =>
    inspectRuntimes([exeRuntime, dataRuntime], requirements, componentsDir)

  it('needs a fresh install when no runtime was ever installed', () => {
    mkdirSync(dataRuntime, { recursive: true }) // 没有标记文件：未装完的目录不算
    expect(inspect()).toEqual({ ready: null, update: null })
  })

  it('uses a runtime whose manifests all match', () => {
    writeRuntime(dataRuntime, fileHash(requirements), { qwen: fileHash(join(componentsDir, 'qwen.txt')) })
    expect(inspect()).toEqual({ ready: dataRuntime, update: null })
  })

  it('updates the runtime in place when the base manifest changed', () => {
    writeRuntime(exeRuntime, 'old-hash', { qwen: fileHash(join(componentsDir, 'qwen.txt')) })
    expect(inspect()).toEqual({
      ready: null,
      update: { dir: exeRuntime, base: true, components: ['qwen'], outdatedComponents: [] }
    })
  })

  it('updates when only an installed component changed', () => {
    writeRuntime(dataRuntime, fileHash(requirements), { qwen: 'old-hash' })
    expect(inspect().update).toEqual({ dir: dataRuntime, base: false, components: ['qwen'], outdatedComponents: ['qwen'] })
  })

  it('keeps updating after an interrupted update', () => {
    writeRuntime(dataRuntime, fileHash(requirements))
    writeFileSync(join(dataRuntime, UPDATING_FLAG), '')
    expect(inspect().update).toMatchObject({ dir: dataRuntime, base: true, components: [] })
  })

  it('updates when an installed component no longer exists', () => {
    writeRuntime(dataRuntime, fileHash(requirements), { gone: 'x' })
    expect(inspect().update).toEqual({ dir: dataRuntime, base: false, components: [], outdatedComponents: [] })
  })

  it('prefers a ready runtime over updating an outdated one', () => {
    writeRuntime(exeRuntime, 'old-hash')
    writeRuntime(dataRuntime, fileHash(requirements))
    expect(inspect()).toEqual({ ready: dataRuntime, update: null })
  })
})
