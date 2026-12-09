import type { GlossaryEntry } from '@shared/realtime'

/** 一行内“原文”与“译文”之间可用的分隔符（按出现位置取最靠前的一个） */
const SEPARATORS = ['=>', '→', '=', '\t']

export interface ParsedGlossary {
  entries: GlossaryEntry[]
  /** 无法识别的行号（从 1 开始），用于在设置中提示 */
  invalid: number[]
}

/**
 * 解析术语表文本：每行一条“原文 = 译文”（也接受 => / → / Tab 分隔）。
 * 空行与 # 开头的注释行忽略；同一原文出现多次时以最后一条为准。
 */
export function parseGlossary(text: string): ParsedGlossary {
  const map = new Map<string, string>()
  const invalid: number[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    let at = -1
    let sep = ''
    for (const s of SEPARATORS) {
      const idx = line.indexOf(s)
      if (idx > 0 && (at < 0 || idx < at)) {
        at = idx
        sep = s
      }
    }
    const source = at > 0 ? line.slice(0, at).trim() : ''
    const target = at > 0 ? line.slice(at + sep.length).trim() : ''
    if (!source || !target) {
      invalid.push(i + 1)
      return
    }
    map.delete(source) // 重新插入，保持“最后一条”的顺序
    map.set(source, target)
  })
  return { entries: [...map].map(([source, target]) => ({ source, target })), invalid }
}
