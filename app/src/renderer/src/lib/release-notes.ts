/**
 * 更新说明（GitHub Release 正文，Markdown）转为简单的段落结构，供更新对话框显示。
 *
 * 只支持 Release 正文用到的语法：标题、列表、段落、**粗体**、`代码`、[链接](地址) 与裸地址。
 * 不生成 HTML（由组件逐段渲染为 React 元素），正文中的任何标签都按普通文字显示。
 * 去掉对应用内更新无用的小节：“下载哪个？”（各安装包说明）与 “New Contributors”；
 * GitHub 自动生成的“xxx by @作者 in <PR 地址>”简化为“xxx #编号”。
 */

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; url: string }

export type NoteBlock =
  | { type: 'heading'; content: Inline[] }
  | { type: 'list'; items: Inline[][] }
  | { type: 'paragraph'; content: Inline[] }

/**
 * 不在应用内显示的小节：section 跳过到下一个标题为止；list 只跳过标题下的列表
 * （GitHub 生成的 New Contributors 列表后紧跟没有标题的 Full Changelog 段落）
 */
const SKIPPED_SECTIONS: { title: RegExp; scope: 'section' | 'list' }[] = [
  { title: /^下载哪个/, scope: 'section' },
  { title: /^which (file|one) to download/i, scope: 'section' },
  { title: /^new contributors$/i, scope: 'list' }
]

const INLINE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)<>]+)/g

/** GitHub 拉取请求 / Issue 地址显示为 #编号 */
function linkLabel(url: string): string {
  const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/(\d+)$/.exec(url)
  return m ? `#${m[1]}` : url
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push({ type: 'text', text: text.slice(last, m.index) })
    if (m[1] !== undefined) out.push({ type: 'bold', text: m[1] })
    else if (m[2] !== undefined) out.push({ type: 'code', text: m[2] })
    else if (m[3] !== undefined) out.push({ type: 'link', text: m[3], url: m[4] })
    else out.push({ type: 'link', text: linkLabel(m[5]), url: m[5] })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) })
  return out
}

/** “feat(app): xxx by @someone in https://github.com/o/r/pull/6” → “feat(app): xxx https://github.com/o/r/pull/6” */
function simplifyGeneratedItem(text: string): string {
  return text.replace(/\s+by @[\w[\]-]+ in (https:\/\/github\.com\/\S+\/pull\/\d+)\s*$/, ' $1')
}

export function parseReleaseNotes(markdown: string): NoteBlock[] {
  const blocks: NoteBlock[] = []
  let skipping: 'section' | 'list' | null = null
  let paragraph: string[] = []
  let list: Inline[][] | null = null

  const flush = (): void => {
    if (paragraph.length) blocks.push({ type: 'paragraph', content: parseInline(paragraph.join(' ')) })
    paragraph = []
    if (list) blocks.push({ type: 'list', items: list })
    list = null
  }

  for (const raw of markdown.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const line = raw.trim()
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      const title = heading[1].trim()
      skipping = SKIPPED_SECTIONS.find((s) => s.title.test(title))?.scope ?? null
      if (!skipping) blocks.push({ type: 'heading', content: parseInline(title) })
      continue
    }
    const item = /^[-*+]\s+(.*)$/.exec(line)
    if (skipping === 'list' && (item || !line)) continue
    if (skipping === 'section') continue
    skipping = null
    if (item) {
      if (paragraph.length) {
        blocks.push({ type: 'paragraph', content: parseInline(paragraph.join(' ')) })
        paragraph = []
      }
      list ??= []
      list.push(parseInline(simplifyGeneratedItem(item[1])))
    } else if (!line) {
      flush()
    } else if (list && /^\s{2,}/.test(raw)) {
      // 列表项的续行
      const lastItem = list[list.length - 1]
      lastItem.push({ type: 'text', text: ' ' }, ...parseInline(line))
    } else {
      if (list) flush()
      paragraph.push(line)
    }
  }
  flush()
  return blocks
}
