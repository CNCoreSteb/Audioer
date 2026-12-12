import { describe, expect, it } from 'vitest'
import { parseInline, parseReleaseNotes } from '../release-notes'

// 与 .github/workflows/release.yml 生成的正文结构一致：固定的下载说明 + GitHub 自动生成的更新列表
const BODY = `## 下载哪个？

| 文件 | 说明 |
|---|---|
| \`*-lite-setup.exe\` | **精简安装版** |

安装版为全机安装。

## What's Changed
* feat(app): 转写后自动翻译 by @CNCoreSteb in https://github.com/CNCoreSteb/Audioer/pull/6
* chore(deps): bump tar by @dependabot[bot] in https://github.com/CNCoreSteb/Audioer/pull/7

## New Contributors
* @someone made their first contribution in https://github.com/CNCoreSteb/Audioer/pull/8

**Full Changelog**: https://github.com/CNCoreSteb/Audioer/compare/v1.0.1...v1.0.2`

describe('parseReleaseNotes', () => {
  it('skips the download guide and new contributors sections', () => {
    const blocks = parseReleaseNotes(BODY)
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'list', 'paragraph'])
    expect(JSON.stringify(blocks)).not.toContain('精简安装版')
    expect(JSON.stringify(blocks)).not.toContain('first contribution')
  })

  it('simplifies generated items to the title and the pull request number', () => {
    const list = parseReleaseNotes(BODY)[1]
    expect(list).toEqual({
      type: 'list',
      items: [
        [
          { type: 'text', text: 'feat(app): 转写后自动翻译 ' },
          { type: 'link', text: '#6', url: 'https://github.com/CNCoreSteb/Audioer/pull/6' }
        ],
        [
          { type: 'text', text: 'chore(deps): bump tar ' },
          { type: 'link', text: '#7', url: 'https://github.com/CNCoreSteb/Audioer/pull/7' }
        ]
      ]
    })
  })

  it('keeps hand-written sections, paragraphs and list continuation lines', () => {
    const blocks = parseReleaseNotes('## 改动\n\n- **转写后翻译**：完成后\n  自动翻译\n- 修复\n\n其他说明\n第二行')
    expect(blocks).toEqual([
      { type: 'heading', content: [{ type: 'text', text: '改动' }] },
      {
        type: 'list',
        items: [
          [
            { type: 'bold', text: '转写后翻译' },
            { type: 'text', text: '：完成后' },
            { type: 'text', text: ' ' },
            { type: 'text', text: '自动翻译' }
          ],
          [{ type: 'text', text: '修复' }]
        ]
      },
      { type: 'paragraph', content: [{ type: 'text', text: '其他说明 第二行' }] }
    ])
  })

  it('returns nothing for an empty body', () => {
    expect(parseReleaseNotes('')).toEqual([])
    expect(parseReleaseNotes('<!-- 注释 -->\n\n')).toEqual([])
  })
})

describe('parseInline', () => {
  it('parses code, markdown links and bare urls; leaves html as text', () => {
    expect(parseInline('用 `uv` 看 [文档](https://example.com/a) 或 https://example.com/b <b>x</b>')).toEqual([
      { type: 'text', text: '用 ' },
      { type: 'code', text: 'uv' },
      { type: 'text', text: ' 看 ' },
      { type: 'link', text: '文档', url: 'https://example.com/a' },
      { type: 'text', text: ' 或 ' },
      { type: 'link', text: 'https://example.com/b', url: 'https://example.com/b' },
      { type: 'text', text: ' <b>x</b>' }
    ])
  })

  it('does not turn javascript: or other schemes into links', () => {
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ type: 'text', text: '[x](javascript:alert(1))' }])
  })
})
