import { describe, expect, it } from 'vitest'
import type { IndexEngineUsage } from '@jktantan/dsh-plugin-structgraph-service'
import { engineUsageText, engineValue } from '../src/engine-usage.ts'

const usage: IndexEngineUsage = {
  requested: 'auto',
  actual: 'mixed',
  nativeFiles: 7,
  fallback: {
    disabled: 1,
    unavailable: 2,
    callFailed: 3,
    invalidResponse: 4,
    declined: 5,
    unsupportedLanguage: 6,
  },
}

describe('engine usage presentation', () => {
  it('projects persisted camelCase usage into the snake-case wire shape', () => {
    expect(engineValue(usage)).toEqual({
      requested: 'auto',
      actual: 'mixed',
      native_files: 7,
      fallback: {
        disabled: 1,
        unavailable: 2,
        call_failed: 3,
        invalid_response: 4,
        declined: 5,
        unsupported_language: 6,
      },
    })
  })

  it('summarizes an all-native run in English without a fallback breakdown', () => {
    const value = engineValue({
      requested: 'rust',
      actual: 'rust',
      nativeFiles: 12,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    expect(value.fallback).toEqual({
      disabled: 0, unavailable: 0, call_failed: 0, invalid_response: 0, declined: 0, unsupported_language: 0,
    })
    expect(engineUsageText(value))
      .toBe('Extraction engine: requested rust, actual rust; Rust extracted 12 files, JavaScript fallback 0 files.')
  })

  it('lists only non-zero fallback classes in English, in protocol order', () => {
    expect(engineUsageText({
      requested: 'auto',
      actual: 'mixed',
      native_files: 7,
      fallback: {
        disabled: 3,
        unavailable: 0,
        call_failed: 2,
        invalid_response: 0,
        declined: 5,
        unsupported_language: 4,
      },
    })).toBe('Extraction engine: requested auto, actual mixed; Rust extracted 7 files, JavaScript fallback 14 files (disabled 3, call failed 2, declined 5, unsupported language 4).')
  })

  it('uses every class label and omits the Chinese breakdown when nothing fell back', () => {
    expect(engineUsageText(engineValue(usage), 'zh')).toBe(
      '抽取引擎：请求 auto，实际 mixed；Rust 抽取 7 个文件，JavaScript 回退 21 个文件（已禁用 1、原生不可用 2、调用失败 3、响应无效 4、解析拒绝 5、不支持的语言 6）。',
    )
    expect(engineUsageText({
      requested: 'rust',
      actual: 'js',
      native_files: 0,
      fallback: { disabled: 0, unavailable: 0, call_failed: 0, invalid_response: 0, declined: 0, unsupported_language: 0 },
    }, 'zh')).toBe('抽取引擎：请求 rust，实际 js；Rust 抽取 0 个文件，JavaScript 回退 0 个文件。')
  })

  it('keeps Chinese class order and labels for a partial breakdown', () => {
    expect(engineUsageText({
      requested: 'auto',
      actual: 'js',
      native_files: 0,
      fallback: { disabled: 0, unavailable: 2, call_failed: 0, invalid_response: 1, declined: 0, unsupported_language: 6 },
    }, 'zh')).toBe(
      '抽取引擎：请求 auto，实际 js；Rust 抽取 0 个文件，JavaScript 回退 9 个文件（原生不可用 2、响应无效 1、不支持的语言 6）。',
    )
  })
})
