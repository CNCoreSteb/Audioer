import type { TargetLanguage, TranslatorConfig } from '@shared/realtime'
import type { Task } from '@shared/types'
import { useModels } from '@/store/models'
import { useSettings } from '@/store/settings'
import { parseGlossary } from './glossary'
import { resolveBuiltinModel } from './models'

/**
 * 设置页中当前选用的翻译服务（非敏感部分），实时翻译与文件任务翻译共用。
 * API Key 不在其中：由主进程从加密存储读取后直接同步给后端。
 */
export function currentTranslator(): TranslatorConfig {
  const { translation } = useSettings.getState()
  // 档案与术语表对所有引擎生效（DeepL 由后端忽略术语表）
  const common = { profile: translation.profile, glossary: parseGlossary(translation.glossary).entries }
  if (translation.engine === 'builtin') {
    // 没有已安装的翻译模型时 modelId 为空，后端会给出提示
    const model = resolveBuiltinModel(useModels.getState().models, translation.builtin.modelId)
    return { engine: 'builtin', modelId: model?.id ?? '', ...common }
  }
  return translation.engine === 'local'
    ? { engine: 'local', provider: 'openai-compatible', ...translation.local, ...common }
    : { engine: 'cloud', ...translation.cloud, ...common }
}

/** 文件任务翻译的默认目标语言：沿用实时翻译的目标语言，与原文相同时换成另一种 */
export function defaultTranslateTarget(task: Task): TargetLanguage {
  const preferred = task.translation?.target ?? useSettings.getState().live.target
  const source = task.detectedLanguage
  if (preferred !== source) return preferred
  return source === 'zh' ? 'en' : 'zh'
}
