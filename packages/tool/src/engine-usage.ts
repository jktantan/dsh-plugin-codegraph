/**
 * Presentation helpers for the extraction engine usage written to the layout's selected `status.json`.
 *
 * One vocabulary for the model-facing tool, the system-prompt hint and the human command: the raw
 * persisted counts use camelCase field names, while the model-facing output schema is snake_case.
 */

import type { IndexEngineUsage } from '@jktantan/dsh-plugin-structgraph-service'

/** Which localization of the rendered sentence to return. */
export type EngineUsageLocale = 'en' | 'zh'

/** Snake-case projection of the six fallback classes, mirroring `fallback` in the output schema. */
export interface EngineFallbackValue {
  readonly disabled: number
  readonly unavailable: number
  readonly call_failed: number
  readonly invalid_response: number
  readonly declined: number
  readonly unsupported_language: number
}

/** Snake-case engine usage as the model-facing tools expose it. */
export interface EngineUsageValue {
  /** Engine mode requested for the run; string because the output schema infers plain strings. */
  readonly requested: string
  /** Engine outcome actually observed for the run. */
  readonly actual: string
  readonly native_files: number
  readonly fallback: EngineFallbackValue
}

/** The six fallback classes in rendering order; the same order as the status interface. */
const FALLBACK_FIELDS = ['disabled', 'unavailable', 'call_failed', 'invalid_response', 'declined', 'unsupported_language'] as const
type FallbackField = (typeof FALLBACK_FIELDS)[number]

const LABELS: Record<EngineUsageLocale, Record<FallbackField, string>> = {
  en: {
    disabled: 'disabled',
    unavailable: 'native unavailable',
    call_failed: 'call failed',
    invalid_response: 'invalid response',
    declined: 'declined',
    unsupported_language: 'unsupported language',
  },
  zh: {
    disabled: '已禁用',
    unavailable: '原生不可用',
    call_failed: '调用失败',
    invalid_response: '响应无效',
    declined: '解析拒绝',
    unsupported_language: '不支持的语言',
  },
}

/**
 * Project a persisted engine record into the tools' snake-case wire shape.
 * @param usage - engine usage read from the status sidecar or an index report.
 * @returns the model-facing value with `native_files` and snake-case fallback counts.
 */
export function engineValue(usage: IndexEngineUsage): EngineUsageValue {
  return {
    requested: usage.requested,
    actual: usage.actual,
    native_files: usage.nativeFiles,
    fallback: {
      disabled: usage.fallback.disabled,
      unavailable: usage.fallback.unavailable,
      call_failed: usage.fallback.callFailed,
      invalid_response: usage.fallback.invalidResponse,
      declined: usage.fallback.declined,
      unsupported_language: usage.fallback.unsupportedLanguage,
    },
  }
}

/**
 * Render one sentence naming what was requested, what actually extracted files and why any file fell
 * back to JavaScript. Only non-zero fallback classes are listed so a successful native run stays
 * short; when all are zero the parenthesised breakdown is omitted.
 * @param value - engine usage in wire shape.
 * @param locale - `en` for the model-facing outputs or `zh` for the `/structgraph` command.
 * @returns the sentence, without a trailing newline.
 */
export function engineUsageText(value: EngineUsageValue, locale: EngineUsageLocale = 'en'): string {
  const labels = LABELS[locale]
  const parts = FALLBACK_FIELDS
    .filter(field => value.fallback[field] > 0)
    .map(field => `${labels[field]} ${value.fallback[field]}`)
  const fallbackTotal = FALLBACK_FIELDS.reduce((sum, field) => sum + value.fallback[field], 0)
  if (locale === 'zh') {
    const detail = parts.length === 0 ? '' : `（${parts.join('、')}）`
    return `抽取引擎：请求 ${value.requested}，实际 ${value.actual}；Rust 抽取 ${value.native_files} 个文件，JavaScript 回退 ${fallbackTotal} 个文件${detail}。`
  }
  const detail = parts.length === 0 ? '' : ` (${parts.join(', ')})`
  return `Extraction engine: requested ${value.requested}, actual ${value.actual}; Rust extracted ${value.native_files} files, JavaScript fallback ${fallbackTotal} files${detail}.`
}
