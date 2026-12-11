import type { TargetLanguage, TranslatorConfig } from '@shared/realtime'
import type { Task, TranscriptionOptions } from '@shared/types'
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

/**
 * 加入队列 / 重新转写时随请求发送的翻译服务：设置了“转写后翻译”时才需要，转写完成后由后端用它自动翻译。
 * 取当时设置中的翻译服务，之后在设置里更换不影响已加入队列的任务（重新转写时更新）
 */
export function autoTranslator(options: TranscriptionOptions): TranslatorConfig | undefined {
  return options.translateTo ? currentTranslator() : undefined
}

/** 文件任务翻译的默认目标语言：沿用实时翻译的目标语言，与原文相同时换成另一种 */
export function defaultTranslateTarget(task: Task): TargetLanguage {
  const preferred = task.translation?.target ?? useSettings.getState().live.target
  const source = task.detectedLanguage
  if (preferred !== source) return preferred
  return source === 'zh' ? 'en' : 'zh'
}
