/**
 * Vue single-file-component extraction: scan `<script>` / `<script setup>` blocks, parse each with
 * the grammar its `lang` names, and map every extracted position back to the original `.vue` file.
 *
 * The template and style blocks are markup, not JavaScript, and are deliberately skipped: this
 * package's declaration/call/import model has nothing to extract from them. The scanner understands
 * HTML comments, quoted attribute values containing `>`, nested `<template>` elements and whitespace
 * inside a closing tag; malformed markup is reported through `parseError` without throwing away
 * scripts that were already complete. Every position is converted back with the block's own
 * start line and column, so an inline single-line SFC maps columns too.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/vue
 */

import { extractFile } from './extract.ts'
import type { FileExtraction, RawCall, RawDefinition, RawHeritageRef, RawInstantiation, RawTypeReference } from './extract.ts'
import { createParser } from './grammar.ts'
import { languageByName } from './languages.ts'

/** Maps a lowercased script `lang` attribute value to the grammar label that parses it. */
export type VueScriptLanguages = Readonly<Record<string, string>>

/** One complete `<script>` block found in an SFC. `startLine` is 1-based; `startColumn` is 0-based. */
export interface VueScriptBlock {
  readonly lang: string
  readonly content: string
  readonly startLine: number
  readonly startColumn: number
}

/** What one scan of a `.vue` file found; `malformed` means some tag or block was not closed. */
export interface VueScriptScan {
  readonly blocks: readonly VueScriptBlock[]
  readonly malformed: boolean
}

/** A closing tag's half-open source span. */
interface ClosingTag {
  readonly start: number
  readonly end: number
}

/** A source position after scanning, with a 1-based line and 0-based UTF-16 column. */
interface SourcePosition {
  readonly line: number
  readonly column: number
}

/** Find the `>` that ends the tag beginning at `from`, honouring quoted attribute values. */
function findTagEnd(text: string, from: number): number {
  let quote: string | undefined
  for (let index = from; index < text.length; index++) {
    const ch = text[index]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') return index
  }
  return -1
}

/** Convert a 0-based UTF-16 offset into a 1-based line / 0-based column. */
function positionAt(text: string, offset: number): SourcePosition {
  let line = 1
  let lineStart = 0
  for (let index = 0; index < offset; index++) {
    if (text.charCodeAt(index) === 10) {
      line += 1
      lineStart = index + 1
    }
  }
  return { line, column: offset - lineStart }
}

/** The lowercased `lang` attribute of an opening script tag, or `''` when absent. */
function scriptLang(openTag: string): string {
  const match = /(?:^|\s)lang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(openTag)
  if (match === null) return ''
  return ((match[1] ?? match[2] ?? match[3]) as string).trim().toLowerCase()
}

/** Find the first closing tag for `name` at or after `from`, with a real `>` ending it. */
function findClosingTag(text: string, name: string, from: number): ClosingTag | undefined {
  const pattern = new RegExp(`</${name}(?=[\\s>]|$)`, 'gi')
  pattern.lastIndex = from
  const match = pattern.exec(text)
  if (match === null) return undefined
  const end = findTagEnd(text, match.index + match[0].length)
  if (end === -1) return undefined
  return { start: match.index, end: end + 1 }
}

/** Find the end of a nested `<template>` element, skipping HTML comments inside it. */
function findTemplateClose(text: string, from: number): ClosingTag | undefined {
  const pattern = /<!--|<(\/?)template(?=[\s/>]|$)/gi
  pattern.lastIndex = from
  let depth = 1
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const index = match.index
    if (match[1] === undefined) {
      const commentEnd = text.indexOf('-->', index + 4)
      if (commentEnd === -1) return undefined
      pattern.lastIndex = commentEnd + 3
      continue
    }
    const tagEnd = findTagEnd(text, index + match[0].length)
    if (tagEnd === -1) return undefined
    if (match[1] === '/') {
      depth -= 1
      if (depth === 0) return { start: index, end: tagEnd + 1 }
    } else {
      depth += 1
    }
    pattern.lastIndex = tagEnd + 1
  }
  return undefined
}

/** The end offset just past a top-level `<template>` element, or undefined when unclosed. */
function findTemplateEnd(text: string, from: number): number | undefined {
  return findTemplateClose(text, from)?.end
}

/**
 * Find every complete top-level `<script>` block in a Vue SFC and report malformed markup. The
 * scanner is deliberately structural, not a full HTML parser: it knows the three SFC top-level
 * blocks, HTML comments, quoted tag attributes, and nested `<template>` elements, which is what the
 * syntax boundary needs. Any unclosed comment or tag stops the scan at that point, marks `malformed`,
 * and returns the complete blocks found before it.
 * @param text - the whole `.vue` file source.
 * @returns the script blocks in source order, plus whether the markup was malformed.
 */
export function scanVueScriptBlocks(text: string): VueScriptScan {
  const blocks: VueScriptBlock[] = []
  let malformed = false
  const markup = /<!--|<(\/?)(script|template|style)(?=[\s/>]|$)/gi
  for (let match = markup.exec(text); match !== null; match = markup.exec(text)) {
    const index = match.index
    const closing = match[1] === '/'
    if (match[1] === undefined) {
      // `<!--...-->`: the opening alternative has no capture groups, so a matched group 1 is always
      // the slash of a real tag. A comment may contain any tag-looking text.
      const end = text.indexOf('-->', index + 4)
      if (end === -1) {
        malformed = true
        break
      }
      markup.lastIndex = end + 3
      continue
    }
    const name = (match[2] as string).toLowerCase()
    const tagEnd = findTagEnd(text, index + match[0].length)
    if (tagEnd === -1) {
      malformed = true
      break
    }
    if (closing) {
      markup.lastIndex = tagEnd + 1
      continue
    }
    if (name === 'script') {
      const closingTag = findClosingTag(text, 'script', tagEnd + 1)
      if (closingTag === undefined) {
        malformed = true
        break
      }
      const start = positionAt(text, tagEnd + 1)
      blocks.push({
        lang: scriptLang(text.slice(index, tagEnd + 1)),
        content: text.slice(tagEnd + 1, closingTag.start),
        startLine: start.line,
        startColumn: start.column,
      })
      markup.lastIndex = closingTag.end
      continue
    }
    if (name === 'template') {
      const end = findTemplateEnd(text, tagEnd + 1)
      if (end === undefined) {
        malformed = true
        break
      }
      markup.lastIndex = end
      continue
    }
    // `style` is raw text: the first real closing tag ends it, with no nesting to track.
    const closingTag = findClosingTag(text, 'style', tagEnd + 1)
    if (closingTag === undefined) {
      malformed = true
      break
    }
    markup.lastIndex = closingTag.end
  }
  return { blocks, malformed }
}

/** Prefix option `key` when present; module-top-level keys stay `null`. */
function prefixedKey(prefix: string, key: string | null): string | null {
  return key === null ? null : prefix + key
}

/** Map a script-local 1-based line to its original-file line. */
function remapLine(block: VueScriptBlock, line: number): number {
  return block.startLine + line - 1
}

/** Map a script-local column, adding the opening-tag offset only on the script's first line. */
function remapColumn(block: VueScriptBlock, line: number, column: number): number {
  return line === 1 ? block.startColumn + column : column
}

/** Reposition one definition and give its key the block's namespace. */
function remapDefinition(block: VueScriptBlock, prefix: string, definition: RawDefinition): RawDefinition {
  const { key, parentKey, startLine, endLine, startColumn, endColumn, ...rest } = definition
  return {
    ...rest,
    key: prefix + key,
    parentKey: prefixedKey(prefix, parentKey),
    startLine: remapLine(block, startLine),
    endLine: remapLine(block, endLine),
    startColumn: remapColumn(block, startLine, startColumn),
    endColumn: remapColumn(block, endLine, endColumn),
  }
}

/** Reposition one call and give its caller key the block's namespace. */
function remapCall(block: VueScriptBlock, prefix: string, call: RawCall): RawCall {
  return {
    ...call,
    callerKey: prefixedKey(prefix, call.callerKey),
    line: remapLine(block, call.line),
    column: remapColumn(block, call.line, call.column),
  }
}

/** Namespace one heritage reference's source definition key; it carries no position of its own. */
function remapHeritage(prefix: string, heritage: RawHeritageRef): RawHeritageRef {
  return { ...heritage, sourceKey: prefix + heritage.sourceKey }
}

/** Reposition one instantiation and namespace its enclosing definition key. */
function remapInstantiation(block: VueScriptBlock, prefix: string, instantiation: RawInstantiation): RawInstantiation {
  return {
    ...instantiation,
    sourceKey: prefixedKey(prefix, instantiation.sourceKey),
    line: remapLine(block, instantiation.line),
    column: remapColumn(block, instantiation.line, instantiation.column),
  }
}

/** Reposition one type reference and namespace its enclosing definition key. */
function remapTypeReference(block: VueScriptBlock, prefix: string, reference: RawTypeReference): RawTypeReference {
  return {
    ...reference,
    sourceKey: prefixedKey(prefix, reference.sourceKey),
    line: remapLine(block, reference.line),
    column: remapColumn(block, reference.line, reference.column),
  }
}

/** An extraction with no findings, before or after merging every supported script block. */
function emptyExtraction(): FileExtraction {
  return { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }
}

/** Append one block's remapped extraction to the SFC-wide accumulator. */
function appendExtraction(target: FileExtraction, block: VueScriptBlock, index: number, part: FileExtraction): void {
  const prefix = `${index}:`
  target.definitions.push(...part.definitions.map(definition => remapDefinition(block, prefix, definition)))
  target.calls.push(...part.calls.map(call => remapCall(block, prefix, call)))
  target.imports.push(...part.imports)
  target.heritage.push(...part.heritage.map(heritage => remapHeritage(prefix, heritage)))
  target.instantiations.push(...part.instantiations.map(instantiation => remapInstantiation(block, prefix, instantiation)))
  target.typeReferences.push(...part.typeReferences.map(reference => remapTypeReference(block, prefix, reference)))
}

/**
 * Merge per-block extractions produced elsewhere (the native engine) into one SFC extraction in
 * original-file coordinates. Blocks absent from `parts` are skipped exactly as `extractVueFile`
 * skips unsupported `lang` values; every supplied block must already be parse-error-free, because
 * the caller falls back to `extractVueFile` for a block the native engine declined.
 * @param scan - the SFC scan whose blocks produced the extractions.
 * @param parts - script-local extractions keyed by the block's index in `scan.blocks`.
 * @returns the merged extraction with block-namespaced keys and remapped positions.
 */
export function mergeVueScriptExtractions(
  scan: VueScriptScan,
  parts: ReadonlyMap<number, FileExtraction>,
): FileExtraction {
  const extraction = emptyExtraction()
  for (const [index, block] of scan.blocks.entries()) {
    const part = parts.get(index)
    if (part !== undefined) appendExtraction(extraction, block, index, part)
  }
  return extraction
}

/** Top-level `<template>` content ranges in one SFC, skipping comments, scripts, and styles. */
function templateRanges(text: string): { readonly start: number; readonly end: number }[] {
  const ranges: { readonly start: number; readonly end: number }[] = []
  const markup = /<!--|<(\/?)(script|template|style)(?=[\s/>]|$)/gi
  for (let match = markup.exec(text); match !== null; match = markup.exec(text)) {
    const index = match.index
    if (match[1] === undefined) {
      const end = text.indexOf('-->', index + 4)
      if (end === -1) break
      markup.lastIndex = end + 3
      continue
    }
    const tagEnd = findTagEnd(text, index + match[0].length)
    if (tagEnd === -1) break
    if (match[1] === '/') {
      markup.lastIndex = tagEnd + 1
      continue
    }
    const name = (match[2] as string).toLowerCase()
    if (name === 'template') {
      const close = findTemplateClose(text, tagEnd + 1)
      if (close === undefined) break
      ranges.push({ start: tagEnd + 1, end: close.start })
      markup.lastIndex = close.end
      continue
    }
    const closingTag = findClosingTag(text, name, tagEnd + 1)
    if (closingTag === undefined) break
    markup.lastIndex = closingTag.end
  }
  return ranges
}

/** Vue component tag name: PascalCase kept as-is, kebab-case converted to PascalCase; native lowercase tags skipped. */
function templateComponentName(tag: string): string | undefined {
  if (!tag.includes('-') && !/^[A-Z]/.test(tag)) return undefined
  return tag.split('-').filter(part => part.length > 0).map(part => part[0]!.toUpperCase() + part.slice(1)).join('')
}

const TEMPLATE_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'new', 'await', 'in', 'of', 'instanceof', 'void', 'delete', 'throw', 'case', 'do', 'else'])

function pushTemplateCall(text: string, offset: number, calleeName: string, receiver: string | undefined, extraction: FileExtraction): void {
  const position = positionAt(text, offset)
  extraction.calls.push({
    callerKey: null,
    calleeName,
    line: position.line,
    column: position.column,
    isMemberCall: receiver !== undefined,
    ...(receiver === undefined ? {} : { receiverName: receiver }),
  })
}

/** Scan a template expression for called functions, or a bare handler reference for event bindings. */
function scanTemplateExpression(text: string, expression: string, offset: number, extraction: FileExtraction, bareReference: boolean): void {
  if (bareReference) {
    const trimmed = expression.trim()
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(trimmed)) {
      const parts = trimmed.split('.')
      const calleeName = parts[parts.length - 1]!
      const receiver = parts.length > 1 ? parts[parts.length - 2] : undefined
      pushTemplateCall(text, offset + expression.indexOf(trimmed) + trimmed.lastIndexOf(calleeName), calleeName, receiver, extraction)
      return
    }
  }
  const callPattern = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g
  for (let match = callPattern.exec(expression); match !== null; match = callPattern.exec(expression)) {
    const parts = (match[1] as string).split('.')
    const calleeName = parts[parts.length - 1]!
    if (TEMPLATE_KEYWORDS.has(calleeName)) continue
    const receiver = parts.length > 1 ? parts[parts.length - 2] : undefined
    pushTemplateCall(text, offset + match.index + match[0].lastIndexOf(calleeName), calleeName, receiver, extraction)
  }
}

/** Scan one opening tag's bound/event attributes for handler and template-expression calls. */
function scanTemplateAttributes(text: string, tagStart: number, openText: string, extraction: FileExtraction): void {
  const attributePattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  for (let match = attributePattern.exec(openText); match !== null; match = attributePattern.exec(openText)) {
    const name = match[1] as string
    const value = (match[2] ?? match[3]) as string
    const valueOffset = tagStart + match.index + match[0].indexOf(value)
    if (name.startsWith('@') || name.startsWith('v-on:')) {
      scanTemplateExpression(text, value, valueOffset, extraction, true)
    } else if (name.startsWith(':') || name.startsWith('v-bind:') || name === 'v-if' || name === 'v-else-if' || name === 'v-show' || name === 'v-for' || name.startsWith('v-model')) {
      scanTemplateExpression(text, value, valueOffset, extraction, false)
    }
  }
}

/** Scan one `<template>` body for component tags and template-expression calls. */
function scanTemplateContent(text: string, start: number, end: number, extraction: FileExtraction): void {
  let index = start
  while (index < end) {
    const lt = text.indexOf('<', index)
    if (lt === -1 || lt >= end) break
    if (text.startsWith('<!--', lt)) {
      // templateRanges only returns structurally closed templates, so a comment inside one is closed.
      index = text.indexOf('-->', lt + 4) + 3
      continue
    }
    if (text[lt + 1] === '/') {
      const gt = findTagEnd(text, lt + 2)
      /* v8 ignore next -- the enclosing </template> always supplies a closing '>' */
      if (gt === -1) break
      index = gt + 1
      continue
    }
    const nameMatch = /^<([A-Za-z][\w.-]*)/.exec(text.slice(lt, Math.min(end, lt + 80)))
    if (nameMatch === null) {
      index = lt + 1
      continue
    }
    const tagName = nameMatch[1] as string
    const tagEnd = findTagEnd(text, lt + 1 + tagName.length)
    if (tagEnd === -1 || tagEnd >= end) break
    const openText = text.slice(lt, tagEnd + 1)
    const componentName = templateComponentName(tagName)
    if (componentName !== undefined) {
      const position = positionAt(text, lt + 1)
      extraction.typeReferences.push({
        sourceKey: null,
        targetName: componentName,
        line: position.line,
        column: position.column,
        relation: 'references',
        template: true,
      })
    }
    scanTemplateAttributes(text, lt, openText, extraction)
    index = tagEnd + 1
  }
}

/**
 * Add Vue `<template>` relationships to an extraction: component tag usages become template
 * references (resolved by the resolver against script declarations/imports), and event handlers /
 * bound-expression calls become calls attributed to the file node. Positions stay in original-file
 * coordinates. Template/style content never produces declarations.
 * @param text - the whole `.vue` source.
 * @param extraction - the extraction to append to.
 */
export function extractVueTemplate(text: string, extraction: FileExtraction): void {
  for (const range of templateRanges(text)) {
    scanTemplateContent(text, range.start, range.end, extraction)
    const content = text.slice(range.start, range.end)
    const mustache = /\{\{([\s\S]*?)\}\}/g
    for (let match = mustache.exec(content); match !== null; match = mustache.exec(content)) {
      scanTemplateExpression(text, match[1] as string, range.start + match.index + 2, extraction, false)
    }
  }
}

/**
 * Extract one Vue SFC. Scanning is synchronous; each supported script block is parsed by its own
 * grammar (JavaScript, JavaScript/JSX, TypeScript or TSX), and the trees are deleted before the next
 * block loads. A malformed tag, malformed comment or a script with syntax errors sets `parseError`;
 * blocks whose `lang` is not in `scriptLanguages`, or names a grammar this build does not have, are
 * skipped without failing the file. Template and style blocks are never parsed.
 * @param text - the whole `.vue` source.
 * @param scriptLanguages - the SFC container's `lang` → grammar label map from `LANGUAGE_TABLE`.
 * @returns the merged extraction in original `.vue` coordinates and the parse-error flag.
 */
export async function extractVueFile(
  text: string,
  scriptLanguages: VueScriptLanguages,
): Promise<{ extraction: FileExtraction; parseError: boolean }> {
  const scan = scanVueScriptBlocks(text)
  const extraction = emptyExtraction()
  let parseError = scan.malformed
  for (const [index, block] of scan.blocks.entries()) {
    const language = scriptLanguages[block.lang]
    if (language === undefined) continue
    const grammar = languageByName(language)
    if (grammar === undefined) continue
    const parser = await createParser(grammar)
    let tree: ReturnType<typeof parser.parse> = null
    try {
      tree = parser.parse(block.content)
      /* v8 ignore next 2 -- createParser() always assigns a language before returning; parse() returns
       * null only when the parser has none. */
      if (tree === null) continue
      if (tree.rootNode.hasError) parseError = true
      appendExtraction(extraction, block, index, extractFile(tree, grammar))
    } finally {
      /* v8 ignore next -- the same impossible null as the check above: parse() returns null only
       * when the parser has no language, which createParser() never returns. */
      tree?.delete()
      parser.delete()
    }
  }
  extractVueTemplate(text, extraction)
  return { extraction, parseError }
}
