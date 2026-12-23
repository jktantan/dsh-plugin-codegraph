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
function findTemplateEnd(text: string, from: number): number | undefined {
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
      if (depth === 0) return tagEnd + 1
    } else {
      depth += 1
    }
    pattern.lastIndex = tagEnd + 1
  }
  return undefined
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
  return { extraction, parseError }
}
