import type { TargetLanguage, TranslatorConfig } from '@shared/realtime'
import type { Task } from '@shared/types'
import { useSettings } from '@/store/settings'

/**
 * 设置页中当前选用的翻译服务（非敏感部分），实时翻译与文件任务翻译共用。
 * API Key 不在其中：由主进程从加密存储读取后直接同步给后端。
 */
export function currentTranslator(): TranslatorConfig {
  const { translation } = useSettings.getState()
  return translation.engine === 'local'
    ? { engine: 'local', provider: 'openai-compatible', ...translation.local }
    : { engine: 'cloud', ...translation.cloud }
}

/** 文件任务翻译的默认目标语言：沿用实时翻译的目标语言，与原文相同时换成另一种 */
export function defaultTranslateTarget(task: Task): TargetLanguage {
  const preferred = task.translation?.target ?? useSettings.getState().live.target
  const source = task.detectedLanguage
  if (preferred !== source) return preferred
  return source === 'zh' ? 'en' : 'zh'
}
