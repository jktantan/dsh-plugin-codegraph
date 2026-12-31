/**
 * 会话底部图谱状态入口的客户端测试。
 *
 * packages/panel 没有构建步骤：client.js 由宿主在浏览器里经 window.__ModuleLoader__.load 装入。
 * 这里不拉起真实 React DOM，而是用 node:vm 执行同一个文件，提供一个只实现组件用到的那几个
 * hook 的最小 React：useState/useRef/useEffect（带依赖比较与 cleanup）、createPortal。
 * 测试手动 render、flushEffects，fetch 与 document 都是本文件内的假的实现。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = resolve(HERE, '../lib/client.js')
const SOURCE = readFileSync(CLIENT_PATH, 'utf8')
const API = '/dsh-plugin-codegraph/api'

type El = { type: any; props: Record<string, any>; children: any[] }
type FetchCall = { url: string; init: any }

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

function makeFetch(handler: (url: string, init: any) => any) {
  const calls: FetchCall[] = []
  const fn = async (url: string, init?: any) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return { fn, calls }
}

function settle() {
  return new Promise<void>((resolveSettle) => {
    setTimeout(() => {
      setTimeout(() => resolveSettle(), 0)
    }, 0)
  })
}

function isEl(node: any): node is El {
  return node !== null && typeof node === 'object' && typeof node.type !== 'undefined' && typeof node.props === 'object'
}

function walk(node: any, visit: (el: El) => void) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (!isEl(node)) return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(tree: any, predicate: (el: El) => boolean): El[] {
  const out: El[] = []
  walk(tree, (el) => {
    if (predicate(el)) out.push(el)
  })
  return out
}

function textOf(node: any): string {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(' ')
  if (isEl(node)) return textOf(node.children)
  return ''
}

function buttons(tree: any): El[] {
  return findAll(tree, (el) => el.type === 'button')
}

function buttonByText(tree: any, label: string): El {
  const hit = buttons(tree).find((button) => textOf(button) === label)
  if (!hit) throw new Error('未找到按钮：' + label + '；现有：' + buttons(tree).map(textOf).join(' | '))
  return hit
}

function pillOf(tree: any): El {
  const hit = findAll(tree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'dialog')[0]
  if (!hit) throw new Error('未找到图谱状态胶囊')
  return hit
}

function anchorOf(tree: any): El {
  const hit = findAll(tree, (el) => el.props['data-composer-stat'] === 'codegraph')[0]
  if (!hit) throw new Error('未找到图谱状态入口')
  return hit
}

function dialogOf(tree: any): El | undefined {
  return findAll(tree, (el) => el.props.role === 'dialog')[0]
}

function toneOf(tree: any): string {
  return String(anchorOf(tree).props['data-codegraph-state'])
}

const STATUS = {
  indexedAt: Date.UTC(2026, 10, 3, 2, 37),
  filesIndexed: 12,
  filesMinified: 3,
  nodeCount: 34,
  edgeCount: 56,
  unresolvedCount: 7,
  unresolvedLikelyInternalCount: 2,
  languages: [
    { language: 'typescript', fileCount: 9 },
    { language: 'javascript', fileCount: 3 },
  ],
}

const RICH_STATUS = {
  ...STATUS,
  engine: {
    requested: 'auto',
    actual: 'mixed',
    nativeFiles: 4,
    fallback: {
      disabled: 0,
      unavailable: 1,
      callFailed: 0,
      invalidResponse: 2,
      declined: 0,
      unsupportedLanguage: 0,
    },
  },
}

function okBody(status: any = STATUS, extra: any = {}) {
  return { ok: true, root: '/tmp/ws', status, staleFileCount: 0, staleFileCountTruncated: false, failure: null, ...extra }
}

function missingBody(extra: any = {}) {
  return {
    ok: false,
    root: '/tmp/ws',
    reason: 'missing',
    message: '这个工作区还没有索引，先跑一次 codegraph_index',
    failure: null,
    ...extra,
  }
}

interface SetupOptions {
  sessionId?: string
  cwd?: string | null
  registerThrows?: boolean
  injectThrows?: boolean
  /** 模拟官方 locale 服务当前语言；null 表示旧宿主没有 locale 服务。 */
  locale?: string | null
  localeRegisterThrows?: boolean
}

type HookStore = {
  hooks: any[]
  effectSlots: Array<{ deps: any[] | undefined; cleanup: (() => void) | undefined } | undefined>
  pendingEffects: Map<number, { effect: () => any; deps: any[] | undefined }>
}

function setup(options: SetupOptions = {}) {
  const sessionId = options.sessionId ?? 'session-1'
  const sessionState: any = { ids: [sessionId], byId: {}, phase: 'ready', projectionsBySession: {} }
  const initialCwd = options.cwd === undefined ? '/tmp/ws' : options.cwd
  sessionState.byId[sessionId] = initialCwd === null ? { id: sessionId } : { id: sessionId, cwd: initialCwd }
  const useSessions = (selector: (state: any) => any) => selector(sessionState)

  const warnings: any[][] = []
  const consoleSpy = { warn: (...args: any[]) => warnings.push(args) }

  const stores = new Map<any, HookStore>()
  let hooks: any[] = []
  let effectSlots: HookStore['effectSlots'] = []
  let pendingEffects: HookStore['pendingEffects'] = new Map()
  let cursor = 0
  const portalCalls: Array<{ node: any; container: any }> = []
  const refObjects = new Set<any>()
  const elementNodes = new WeakMap<any, any>()
  const listeners = new Map<string, Set<(event: any) => void>>()
  const winListeners = new Map<string, Set<(event: any) => void>>()
  let doc: any

  /** 最小 DOM 节点：只实现弹层焦点管理用到的 focus/contains/querySelectorAll。 */
  function nodeFor(element: any) {
    let node = elementNodes.get(element)
    if (node) return node
    node = {
      _el: element,
      get tagName() { return String(element.type).toUpperCase() },
      get disabled() { return element.props.disabled === true },
      get tabIndex() {
        if (element.props.tabIndex !== undefined) return element.props.tabIndex
        return element.type === 'button' || element.type === 'a' ? 0 : -1
      },
      focus() { doc.activeElement = node },
      contains(target: any) {
        if (!target) return false
        if (target === node) return true
        const underlying = target._el ?? target
        return containsEl(element, underlying)
      },
      querySelectorAll(selector: string) {
        const out: any[] = []
        walk(element, (el) => {
          if (typeof selector !== 'string') return
          const focusable = el.type === 'button'
            ? el.props.disabled !== true && (el.props.tabIndex === undefined || el.props.tabIndex !== -1)
            : (el.props.href !== undefined || (typeof el.props.tabIndex === 'number' && el.props.tabIndex >= 0))
          if (focusable) out.push(nodeFor(el))
        })
        return out
      },
    }
    elementNodes.set(element, node)
    return node
  }

  function containsEl(root: any, target: any): boolean {
    if (root === target) return true
    if (!isEl(root)) return false
    return (root.children ?? []).some((child: any) => containsEl(child, target))
  }

  function bindRefs(node: any) {
    if (node === null || node === undefined || node === false) return
    if (Array.isArray(node)) {
      for (const child of node) bindRefs(child)
      return
    }
    if (!isEl(node)) return
    const ref = node.props.ref
    if (ref && typeof ref === 'object') ref.current = nodeFor(node)
    for (const child of node.children ?? []) bindRefs(child)
  }

  const React = {
    createElement(type: any, props: any, ...children: any[]) {
      const element = { type, props: props ?? {}, children }
      if (props && props.ref && typeof props.ref === 'object') refObjects.add(props.ref)
      return element
    },
    useState(initial: any) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      const set = (next: any) => {
        hooks[index] = typeof next === 'function' ? next(hooks[index]) : next
      }
      return [hooks[index], set]
    },
    useRef(initial: any) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useEffect(effect: () => any, deps?: any[]) {
      const index = cursor++
      const previous = effectSlots[index]
      const previousDeps = previous ? previous.deps : undefined
      const same =
        !!previous &&
        Array.isArray(previousDeps) &&
        Array.isArray(deps) &&
        previousDeps.length === deps.length &&
        deps.every((dep: any, depIndex: number) => Object.is(dep, previousDeps[depIndex]))
      if (!same) pendingEffects.set(index, { effect, deps })
    },
  }
  const ReactDOM = {
    createPortal(node: any, container: any) {
      portalCalls.push({ node, container })
      return node
    },
  }

  doc = {
    body: { tagName: 'BODY' },
    visibilityState: 'visible',
    activeElement: null,
    addEventListener(type: string, fn: any) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: any) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: any) {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn(event)
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
  doc.activeElement = doc.body
  const win: any = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener(type: string, fn: any) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: any) {
      winListeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: any) {
      for (const fn of Array.from(winListeners.get(type) ?? [])) fn(event)
    },
    listenerCount(type: string) {
      return winListeners.get(type)?.size ?? 0
    },
    __ModuleLoader__: {
      load(spec: any) {
        loads.push(spec)
      },
    },
  }
  const loads: any[] = []
  // 计时器与 Date 动态委托给当前全局，使测试里的 vi.useFakeTimers() 能接管客户端代码。
  function PanelDate(...args: any[]) {
    if (args.length === 0) return new globalThis.Date()
    return new (globalThis.Date as any)(...args)
  }
  ;(PanelDate as any).now = () => globalThis.Date.now()
  ;(PanelDate as any).parse = (text: string) => globalThis.Date.parse(text)
  ;(PanelDate as any).UTC = (...args: any[]) => Reflect.apply(globalThis.Date.UTC, globalThis.Date, args)
  ;(PanelDate as any).prototype = globalThis.Date.prototype
  const sandbox: any = {
    window: win,
    document: doc,
    console: consoleSpy,
    Date: PanelDate,
    setTimeout: (...args: any[]) => (globalThis.setTimeout as any)(...args),
    clearTimeout: (...args: any[]) => (globalThis.clearTimeout as any)(...args),
    setInterval: (...args: any[]) => (globalThis.setInterval as any)(...args),
    clearInterval: (...args: any[]) => (globalThis.clearInterval as any)(...args),
  }
  runInNewContext(SOURCE, sandbox, { filename: CLIENT_PATH })
  if (loads.length !== 1) throw new Error('期望客户端刚好注册一次模块，实际 ' + loads.length)
  const spec = loads[0]
  const requireFn = (name: string) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error('测试 harness 不认识模块 ' + name)
  }
  const mod = spec.factory(requireFn)

  const injectCalls: string[] = []
  const injectResults: any[] = []
  const registerCalls: Array<{ params: any; component: any }> = []
  const localeDictionaries = new Map<string, any>()
  const localeCleanups: any[] = []
  const localeEffectCalls: string[] = []
  let currentLocale = options.locale === undefined ? 'zh' : options.locale
  let localeRevision = 1
  let currentTranslations: { key: string; t: (key: string, params?: Record<string, any>) => string } | null = null
  const localeService = options.locale === null ? null : {
    register(namespace: string, dictionaries: any) {
      if (options.localeRegisterThrows) throw new Error('locale register failed')
      if (localeDictionaries.has(namespace)) throw new Error('duplicate locale namespace: ' + namespace)
      localeDictionaries.set(namespace, dictionaries)
      localeRevision += 1
      return () => { localeDictionaries.delete(namespace) }
    },
    bind(namespace: string) {
      return (key: string, params?: Record<string, any>) => {
        const translate = translationsFor(namespace)
        return translate ? translate(key, params) : key
      }
    },
  }
  const ctx = {
    get(name: string) {
      return name === 'locale' ? localeService : undefined
    },
    effect(effect: () => any, label: string) {
      localeEffectCalls.push(label)
      const cleanup = effect()
      localeCleanups.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    slots: {
      inject(name: string, factory: () => any) {
        injectCalls.push(name)
        if (options.injectThrows) throw new Error('inject failed')
        const result = factory()
        injectResults.push(result)
        return result
      },
      register(params: any, component: any) {
        if (options.registerThrows) throw new Error('register failed')
        registerCalls.push({ params, component })
        return () => {}
      },
    },
  }
  // Cordis 在声明的必需服务全部就绪前不会调用 apply。这里只模拟 locale 的门控：
  // 旧实现 inject 只有 slots，会在 locale 未激活时提前 apply，从而注册出无 t 的英文入口。
  const missingDependencies = (mod.inject as string[]).filter((dependency) =>
    dependency !== 'slots' && !(dependency === 'locale' && localeService !== null))
  if (missingDependencies.length === 0) mod.apply(ctx)
  const Component = registerCalls[0] ? registerCalls[0].component : null

  function translationsFor(namespace: string | undefined) {
    if (!namespace || !localeDictionaries.has(namespace) || currentLocale === null) return null
    const key = namespace + ':' + String(currentLocale) + ':' + String(localeRevision)
    if (currentTranslations && currentTranslations.key === key) return currentTranslations.t
    const dictionaries = localeDictionaries.get(namespace)
    const english = dictionaries.en ?? {}
    const active = currentLocale === 'zh' ? (dictionaries.zh ?? {}) : english
    const t = (translationKey: string, params?: Record<string, any>) => {
      const template = Object.prototype.hasOwnProperty.call(active, translationKey)
        ? active[translationKey]
        : Object.prototype.hasOwnProperty.call(english, translationKey) ? english[translationKey] : translationKey
      if (typeof template !== 'string') return translationKey
      if (!params) return template
      return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match: string, name: string) =>
        Object.prototype.hasOwnProperty.call(params, name) && params[name] !== null && params[name] !== undefined
          ? String(params[name])
          : match)
    }
    currentTranslations = { key, t }
    return t
  }

  function storeFor(component: any): HookStore {
    let store = stores.get(component)
    if (!store) {
      store = { hooks: [], effectSlots: [], pendingEffects: new Map() }
      stores.set(component, store)
    }
    return store
  }

  function render(component: any = Component) {
    const registration = registerCalls.find((entry) => entry.component === component)
    const store = storeFor(component)
    hooks = store.hooks
    effectSlots = store.effectSlots
    pendingEffects = store.pendingEffects
    cursor = 0
    for (const ref of refObjects) ref.current = null
    const t = translationsFor(registration?.params?.locale)
    const tree = component ? component(t ? { sessionId, useSessions, t } : { sessionId, useSessions }) : null
    bindRefs(tree)
    return tree
  }

  function renderView() {
    const registration = registerCalls.find((entry) => entry.params?.name === 'conversation.view')
    return registration ? render(registration.component) : null
  }

  function flushEffects() {
    const batch = Array.from(pendingEffects.entries()).sort((a, b) => a[0] - b[0])
    pendingEffects.clear()
    for (const [index, entry] of batch) {
      const previous = effectSlots[index]
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = entry.effect()
      effectSlots[index] = { deps: entry.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }

  /** 模拟卸载：运行该组件已注册的 effect cleanup，之后计时器与监听不得残留。 */
  function unmount(component: any = Component) {
    const store = stores.get(component)
    if (!store) return
    for (const slot of store.effectSlots) {
      if (slot && typeof slot.cleanup === 'function') {
        slot.cleanup()
        slot.cleanup = undefined
      }
    }
  }

  return {
    spec,
    module: mod,
    sandbox,
    window: win,
    document: doc,
    windowListeners: winListeners,
    sessionState,
    nodeOf(element: any) {
      return nodeFor(element)
    },
    unmount,
    setVisibility(state: 'visible' | 'hidden', dispatch = true) {
      doc.visibilityState = state
      if (dispatch) doc.dispatch('visibilitychange', {})
    },
    setCwd(value: string | null | undefined) {
      if (value === null || value === undefined) delete sessionState.byId[sessionId].cwd
      else sessionState.byId[sessionId].cwd = value
    },
    injectCalls,
    injectResults,
    registerCalls,
    params: registerCalls[0] ? registerCalls[0].params : undefined,
    get viewParams() {
      const registration = registerCalls.find((entry) => entry.params?.name === 'conversation.view')
      return registration ? registration.params : undefined
    },
    get viewComponent() {
      const registration = registerCalls.find((entry) => entry.params?.name === 'conversation.view')
      return registration ? registration.component : undefined
    },
    Component,
    render,
    renderView,
    flushEffects,
    portalCalls,
    warnings,
    localeDictionaries,
    localeCleanups,
    localeEffectCalls,
    setLocale(locale: string | null) {
      currentLocale = locale
      localeRevision += 1
      currentTranslations = null
    },
  }
}

type App = ReturnType<typeof setup>

async function boot(app: App) {
  let tree = app.render()
  app.flushEffects()
  await settle()
  tree = app.render()
  return tree
}

async function openPanel(app: App, tree: any) {
  await pillOf(tree).props.onClick()
  tree = app.render()
  app.flushEffects()
  await settle()
  return app.render()
}

async function bootView(app: App) {
  let tree = app.renderView()
  app.flushEffects()
  await settle()
  tree = app.renderView()
  return tree
}

describe('客户端模块契约', () => {
  it('注册会话底部胶囊与 conversation.view 看板，不碰 settings.section', () => {
    const app = setup()
    expect(app.spec.id).toBe('@jktantan/dsh-plugin-codegraph-panel')
    expect(app.module.name).toBe('codegraph-panel-client')
    expect(app.module.inject).toEqual(['slots', 'locale'])
    expect(typeof app.module.apply).toBe('function')
    expect(app.injectCalls).toEqual(['conversation.composer.dock', 'conversation.view'])
    expect(app.params).toMatchObject({ name: 'conversation.composer.dock', id: 'codegraph', order: 2 })
    expect(app.viewParams).toMatchObject({ name: 'conversation.view', id: 'codegraph', order: 31 })
    expect(typeof app.Component).toBe('function')
    expect(app.registerCalls).toHaveLength(2)
    expect(typeof app.registerCalls[1]!.component).toBe('function')
    expect(app.injectCalls).not.toContain('settings.section')
    expect(JSON.stringify(app.registerCalls.map((entry) => entry.params))).not.toContain('settings.section')
  })

  it('注册抛错只记录警告，不拖垮宿主', () => {
    const app = setup({ registerThrows: true })
    expect(app.warnings.length).toBe(2)
    expect(String(app.warnings[0]![0])).toContain('注册 conversation.composer.dock 失败')
    expect(String(app.warnings[1]![0])).toContain('注册 conversation.view 失败')
  })

  it('注入抛错只记录警告，不拖垮宿主', () => {
    const app = setup({ injectThrows: true })
    expect(app.warnings.length).toBe(2)
    expect(String(app.warnings[0]![0])).toContain('注入 conversation.composer.dock 失败')
    expect(String(app.warnings[1]![0])).toContain('注入 conversation.view 失败')
  })
})

describe('会话底部图谱状态胶囊', () => {
  it('默认按当前会话 cwd 读取：读取中 → 最新（绿色），不再接受手输目录', async () => {
    const app = setup({ cwd: '/tmp/工程 a' })
    const fetchMock = makeFetch(() => jsonResponse(okBody()))
    app.sandbox.fetch = fetchMock.fn

    let tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 读取中…')
    expect(toneOf(tree)).toBe('muted')
    app.flushEffects()
    expect(fetchMock.calls[0]!.url).toBe(API + '/state?sessionId=session-1')
    expect(fetchMock.calls[0]!.init).toBeUndefined()

    await settle()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    expect(toneOf(tree)).toBe('ok')
    expect(findAll(tree, (el) => el.type === 'input')).toHaveLength(0)
    expect(findAll(tree, (el) => el.props.readOnly === true)).toHaveLength(0)
  })

  it('会话工作区切换后按新的 cwd 重新读取', async () => {
    const app = setup({ cwd: '/tmp/a' })
    let calls = 0
    const fetchMock = makeFetch(() => {
      calls += 1
      if (calls > 1) return jsonResponse(okBody({ ...STATUS, nodeCount: 50 }))
      return jsonResponse(okBody())
    })
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    app.setCwd('/tmp/b')
    tree = app.render()
    app.flushEffects()
    expect(fetchMock.calls.map((call) => call.url)).toEqual([
      API + '/state?sessionId=session-1',
      API + '/state?sessionId=session-1',
    ])
    await settle()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 50 符号')
    expect(toneOf(tree)).toBe('ok')
  })

  it('没有会话工作区时不请求，显示灰色未建立，弹层说明原因且不给操作', async () => {
    const app = setup({ cwd: null })
    const fetchMock = makeFetch(() => jsonResponse(okBody()))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(fetchMock.calls).toHaveLength(0)
    expect(textOf(pillOf(tree))).toBe('图谱 未建立')
    expect(toneOf(tree)).toBe('muted')

    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(dialog).toBeTruthy()
    expect(textOf(dialog)).toContain('没有工作区')
    expect(buttons(dialog)).toHaveLength(0)
    expect(fetchMock.calls).toHaveLength(0)
  })

  it.each([
    ['missing', '这个工作区还没有索引，先跑一次 codegraph_index'],
    ['legacy', '这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建'],
  ])('未建图（%s）：灰色「图谱 未建立」，弹层显示路径与说明并提供「建立图谱」', async (reason, message) => {
    const app = setup()
    const fetchMock = makeFetch(() =>
      jsonResponse({ ok: false, root: '/tmp/ws', reason, message, failure: null }, 404),
    )
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 未建立')
    expect(toneOf(tree)).toBe('muted')

    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('/tmp/ws')
    expect(textOf(dialog)).toContain(message)
    expect(buttons(dialog).map(textOf)).toContain('建立图谱')
    expect(buttons(dialog).map(textOf)).not.toContain('重建索引')
  })

  it.each([
    ['missing', '这个工作区还没有索引，先跑一次 codegraph_index'],
    ['legacy', '这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建'],
  ])('旧宿主 404（无 reason）也能从消息识别 %s 并显示未建立', async (_kind, message) => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({ ok: false, root: '/tmp/ws', message }, 404))
    app.sandbox.fetch = fetchMock.fn

    const tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 未建立')
    expect(toneOf(tree)).toBe('muted')
  })
  it.each([
    [404, 'panel.sessionUnavailable', '会话不存在或当前进程无法访问该会话'],
    [400, 'panel.sessionUnavailable', '会话不存在或当前进程无法访问该会话'],
    [404, 'panel.invalidRoot', 'root 必须是一个存在的绝对路径'],
    [400, 'panel.invalidRoot', 'root 必须是一个存在的绝对路径'],
  ] as const)('当前宿主 %i %s 是终态：不向 ?root= 回退，并按 messageKey 展示原因', async (status, messageKey, message) => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({
      ok: false, root: '/tmp/ws', message: '服务端旧中文不应显示', messageKey, failure: null,
    }, status))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(fetchMock.calls.map((call) => call.url)).toEqual([API + '/state?sessionId=session-1'])
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')
    tree = await openPanel(app, tree)
    const dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain(message)
    expect(dialogText).not.toContain('服务端旧中文不应显示')
    // 打开弹层会安静刷新当前 sessionId；两次都不得改成 ?root=。
    expect(fetchMock.calls.map((call) => call.url)).toEqual([
      API + '/state?sessionId=session-1',
      API + '/state?sessionId=session-1',
    ])
  })

  it.each([
    [400, 'zh', '会话工作区包含的根目录过多（最多 1 个）'],
    [404, 'zh', '会话工作区包含的根目录过多（最多 1 个）'],
    [400, 'en', 'The session workspace has too many roots (limit: 1)'],
  ] as const)('当前宿主 panel.sessionTooLarge（HTTP %i，%s）按参数本地化，且不回退 root', async (status, locale, expected) => {
    const app = setup({ locale })
    const fetchMock = makeFetch(() => jsonResponse({
      ok: false, root: '/tmp/ws', message: '服务端旧中文不应显示', messageKey: 'panel.sessionTooLarge',
      messageParams: { maxWorkspaceRoots: 1 }, failure: null,
    }, status))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(fetchMock.calls.map((call) => call.url)).toEqual([API + '/state?sessionId=session-1'])
    expect(textOf(pillOf(tree))).toBe(locale === 'en' ? 'Codegraph: failed' : '图谱 失败')
    tree = await openPanel(app, tree)
    const dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain(expected)
    expect(dialogText).not.toContain('服务端旧中文不应显示')
    expect(fetchMock.calls.map((call) => call.url)).toEqual([
      API + '/state?sessionId=session-1',
      API + '/state?sessionId=session-1',
    ])
  })

  it('旧宿主 400（缺少 messageKey）不是会话路由缺失，不回退 ?root=', async () => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({ ok: false, message: 'Bad Request' }, 400))
    app.sandbox.fetch = fetchMock.fn

    const tree = await boot(app)
    expect(fetchMock.calls.map((call) => call.url)).toEqual([API + '/state?sessionId=session-1'])
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')
  })

  it.each([
    ['缺少 messageKey', { ok: false, message: 'Not Found' }],
    ['未知 messageKey', { ok: false, message: 'future host error', messageKey: 'panel.futureError' }],
  ] as const)('旧宿主 404（%s）在存在工作区时只回退一次 ?root= 并恢复显示', async (_label, errorBody) => {
    const app = setup({ cwd: '/tmp/ws' })
    const fetchMock = makeFetch((url) => {
      if (url.indexOf('sessionId=') >= 0) return jsonResponse(errorBody, 404)
      return jsonResponse(okBody())
    })
    app.sandbox.fetch = fetchMock.fn

    const tree = await boot(app)
    expect(fetchMock.calls.map((call) => call.url)).toEqual([
      API + '/state?sessionId=session-1',
      API + '/state?root=' + encodeURIComponent('/tmp/ws'),
    ])
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    expect(toneOf(tree)).toBe('ok')
  })

  it('看板只有 sessionId、没有 root：旧宿主 404 也不发起 ?root= 请求并显示失败原因', async () => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({ ok: false, message: '旧宿主没有会话路由' }, 404))
    app.sandbox.fetch = fetchMock.fn

    const tree = await bootView(app)
    expect(fetchMock.calls.map((call) => call.url)).toEqual([API + '/state?sessionId=session-1'])
    const text = textOf(tree)
    expect(text).toContain('异常')
    expect(text).toContain('旧宿主没有会话路由')
  })

  it('reindex 的 root/sessionId 冲突错误键由客户端映射为可读文案', async () => {
    const app = setup({ locale: 'en' })
    app.sandbox.fetch = makeFetch((url) => {
      if (url === API + '/reindex') {
        return jsonResponse({ ok: false, message: '服务端中文不应显示', messageKey: 'panel.rootSessionConflict' }, 400)
      }
      return jsonResponse(okBody())
    }).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, 'Rebuild index').props.onClick()
    tree = app.render()
    const dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain('Provide either root or sessionId, not both')
    expect(dialogText).not.toContain('服务端中文不应显示')
  })

  it.each([
    [false, 3, '图谱 34 符号 · 3 文件待更新', '待更新文件 3'],
    [true, 4, '图谱 34 符号 · ≥4 文件待更新', '待更新文件 ≥4'],
  ])('过期状态显示黄色并带待更新文件（truncated=%s）', async (truncated, count, label, staleRow) => {
    const app = setup()
    const fetchMock = makeFetch(() =>
      jsonResponse(okBody(STATUS, { staleFileCount: count, staleFileCountTruncated: truncated })),
    )
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe(label)
    expect(toneOf(tree)).toBe('warn')

    tree = await openPanel(app, tree)
    expect(textOf(dialogOf(tree)!)).toContain(staleRow)
  })

  it('旧路由响应没有 stale/failure 字段时仍显示最新，待更新文件显示占位', async () => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({ ok: true, root: '/tmp/ws', status: STATUS }))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    expect(toneOf(tree)).toBe('ok')

    tree = await openPanel(app, tree)
    expect(textOf(dialogOf(tree)!)).toContain('待更新文件 —')
  })

  it('有索引但存在更新的失败记录：红色「图谱 失败」，弹层显示最近失败原因与来源', async () => {
    const app = setup()
    const failure = { failedAt: STATUS.indexedAt + 60_000, message: 'Error: disk full', source: 'auto' }
    const fetchMock = makeFetch(() =>
      jsonResponse(okBody(STATUS, { staleFileCount: 3, failure })),
    )
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')

    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('最近失败原因')
    expect(textOf(dialog)).toContain('Error: disk full')
    expect(textOf(dialog)).toContain('自动索引')
    expect(textOf(dialog)).toMatch(/索引时间\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
    expect(buttons(dialog).map(textOf)).toContain('重建索引')
  })

  it('未建图且存在最近失败：红色「图谱 失败」，弹层显示失败并提供「建立图谱」', async () => {
    const app = setup()
    const failure = { failedAt: Date.now(), message: 'Error: no permissions', source: 'watch' }
    const fetchMock = makeFetch(() =>
      jsonResponse(missingBody({ message: '还没有索引', failure }), 404),
    )
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')

    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('最近失败原因')
    expect(textOf(dialog)).toContain('Error: no permissions')
    expect(textOf(dialog)).toContain('文件监听')
    expect(buttons(dialog).map(textOf)).toContain('建立图谱')
  })

  it('早于索引时间的旧失败记录不会把最新索引显示成失败', async () => {
    const app = setup()
    const failure = { failedAt: STATUS.indexedAt - 60_000, message: 'Error: old failure', source: 'auto' }
    const fetchMock = makeFetch(() => jsonResponse(okBody(STATUS, { failure })))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    expect(toneOf(tree)).toBe('ok')

    tree = await openPanel(app, tree)
    expect(textOf(dialogOf(tree)!)).not.toContain('最近失败原因')
    expect(textOf(dialogOf(tree)!)).not.toContain('Error: old failure')
  })

  it('状态文件读取失败（unreadable）显示红色失败与原因，并提供「重建索引」', async () => {
    const app = setup()
    const message = '索引状态文件无法解析，先跑一次 codegraph_index 重建'
    const fetchMock = makeFetch(() =>
      jsonResponse({ ok: false, root: '/tmp/ws', reason: 'unreadable', message, failure: null }, 500),
    )
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')

    tree = await openPanel(app, tree)
    expect(textOf(dialogOf(tree)!)).toContain(message)
    expect(buttons(dialogOf(tree)!).map(textOf)).toContain('重建索引')
  })

  it.each([
    ['网络错误', () => { throw new Error('network down') }, '请求失败：network down'],
    ['HTTP 错误', () => ({ ok: false, status: 503, json: async () => ({}) }), 'HTTP 503'],
    ['响应不是 JSON', () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json') } }), '宿主没有返回索引状态'],
  ])('请求异常（%s）显示红色失败，弹层显示原因', async (_name, handler, message) => {
    const app = setup()
    const fetchMock = makeFetch(() => handler())
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')

    tree = await openPanel(app, tree)
    expect(textOf(dialogOf(tree)!)).toContain(message)
    expect(buttons(dialogOf(tree)!).map(textOf)).toContain('重建索引')
  })
})

describe('图谱弹层', () => {
  it('点击胶囊打开 portal 到 document.body 的弹层，显示真实字段与只读工作区；再次点击收起', async () => {
    const root = '/tmp/工程 a'
    const app = setup({ cwd: root })
    const fetchMock = makeFetch(() => jsonResponse(okBody(RICH_STATUS)))
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(dialogOf(tree)).toBeUndefined()
    expect(pillOf(tree).props['aria-expanded']).toBe(false)
    expect(fetchMock.calls).toHaveLength(1)

    await pillOf(tree).props.onClick()
    tree = app.render()
    app.flushEffects()
    await settle()
    tree = app.render()
    const dialog = dialogOf(tree)!
    expect(dialog).toBeTruthy()
    expect(pillOf(tree).props['aria-expanded']).toBe(true)
    // 打开时的静默刷新会更新「数据截至」时间，因此 portal 内容确有一次更新；最新 portal 是当前弹层。
    expect(app.portalCalls).toHaveLength(2)
    const latestPortal = app.portalCalls[app.portalCalls.length - 1]!
    expect(latestPortal.container).toBe(app.document.body)
    expect(latestPortal.node).toBe(dialog)
    expect(fetchMock.calls).toHaveLength(2)
    expect(findAll(tree, (el) => el.type === 'input')).toHaveLength(0)

    const text = textOf(dialog)
    expect(text).toContain('代码图谱')
    expect(text).toContain('当前工作区')
    expect(text).toContain(root)
    expect(text).toContain('索引时间')
    expect(text).toContain('文件 12')
    expect(text).toContain('符号 34')
    expect(text).toContain('边 56')
    expect(text).toContain('未解析 7')
    expect(text).toContain('疑似内部缺口 2')
    expect(text).toContain('跳过生成文件 3')
    expect(text).toContain('待更新文件 0')
    expect(text).toContain('抽取引擎 auto → mixed')
    expect(text).toContain('Rust 抽取 4')
    expect(text).toContain('JS 回退 3')
    expect(text).toContain('回退原因 原生不可用 1 · 响应无效 2')
    expect(text).toContain('语言分布 typescript 9 javascript 3')
    expect(buttons(dialog).map(textOf)).toContain('重建索引')
    expect(findAll(dialog, (el) => el.props.readOnly === true)).toHaveLength(0)
    expect(findAll(dialog, (el) => el.props.contentEditable === true)).toHaveLength(0)

    await pillOf(tree).props.onClick()
    tree = app.render()
    expect(dialogOf(tree)).toBeUndefined()
    expect(pillOf(tree).props['aria-expanded']).toBe(false)
    expect(app.portalCalls).toHaveLength(2)
  })

  it('按 Escape 关闭弹层并移除 document 监听', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody())).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    expect(dialogOf(tree)).toBeTruthy()
    expect(app.document.listenerCount('keydown')).toBe(1)
    expect(app.document.listenerCount('pointerdown')).toBe(1)

    app.document.dispatch('keydown', { key: 'Escape' })
    tree = app.render()
    expect(dialogOf(tree)).toBeUndefined()
    app.flushEffects()
    expect(app.document.listenerCount('keydown')).toBe(0)
    expect(app.document.listenerCount('pointerdown')).toBe(0)
  })

  it('在弹层外按下鼠标也会关闭，并在收起时移除监听', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody())).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    expect(dialogOf(tree)).toBeTruthy()
    expect(app.document.listenerCount('pointerdown')).toBe(1)

    app.document.dispatch('pointerdown', { target: { tagName: 'DIV' } })
    tree = app.render()
    expect(dialogOf(tree)).toBeUndefined()
    app.flushEffects()
    expect(app.document.listenerCount('pointerdown')).toBe(0)
    expect(app.document.listenerCount('keydown')).toBe(0)
  })
})

describe('重建索引与建立图谱', () => {
  it('重建索引：POST 当前 root，构建中显示并禁止重复点击，成功后重读状态', async () => {
    const app = setup()
    let rebuilt = false
    let releasePost: (value: any) => void = () => {}
    const postPromise = new Promise((resolvePost) => { releasePost = resolvePost })
    const fetchMock = makeFetch((url) => {
      if (url === API + '/reindex') {
        return postPromise.then((response) => {
          rebuilt = true
          return response
        })
      }
      return Promise.resolve(jsonResponse(rebuilt ? okBody({ ...STATUS, nodeCount: 50 }) : okBody()))
    })
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    tree = await openPanel(app, tree)
    expect(dialogOf(tree)).toBeTruthy()
    const callsBefore = fetchMock.calls.length

    const pending = buttonByText(dialogOf(tree)!, '重建索引').props.onClick()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 构建中…')
    expect(toneOf(tree)).toBe('muted')
    expect(textOf(dialogOf(tree)!)).toContain('正在构建图谱')
    const building = buttonByText(dialogOf(tree)!, '构建中…')
    expect(building.props.disabled).toBe(true)
    expect(fetchMock.calls.length).toBe(callsBefore + 1)

    await building.props.onClick()
    expect(fetchMock.calls.length).toBe(callsBefore + 1)

    releasePost(jsonResponse({ ok: true, message: '已重建：12 文件 / 50 符号' }))
    await pending
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 50 符号')
    expect(toneOf(tree)).toBe('ok')
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('已重建：12 文件 / 50 符号')
    expect(textOf(dialog)).toContain('符号 50')
    expect(buttonByText(dialog, '重建索引').props.disabled).toBe(false)

    const posts = fetchMock.calls.filter((call) => call.url === API + '/reindex')
    expect(posts).toHaveLength(1)
    expect(posts[0]!.init.method).toBe('POST')
    expect(posts[0]!.init.headers['content-type']).toBe('application/json')
    expect(JSON.parse(posts[0]!.init.body)).toEqual({ sessionId: 'session-1' })
  })

  it('重建索引失败：保留错误、重读失败记录，显示红色失败并允许重试', async () => {
    const app = setup()
    let failed = false
    const failure = { failedAt: STATUS.indexedAt + 60_000, message: 'Error: disk full', source: 'auto' }
    const fetchMock = makeFetch((url) => {
      if (url === API + '/reindex') {
        failed = true
        return jsonResponse({ ok: false, message: 'Error: disk full' }, 500)
      }
      return jsonResponse(failed ? okBody(STATUS, { failure }) : okBody())
    })
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, '重建索引').props.onClick()
    tree = app.render()

    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('Error: disk full')
    expect(textOf(dialog)).toContain('最近失败原因')
    expect(textOf(dialog)).toContain('自动索引')
    expect(buttonByText(dialog, '重建索引').props.disabled).toBe(false)
    expect(textOf(pillOf(tree))).not.toContain('构建中')
  })

  it('未建图时提供「建立图谱」：POST 当前 root，成功后变为已有索引并显示刷新入口', async () => {
    const app = setup()
    let built = false
    const fetchMock = makeFetch((url) => {
      if (url === API + '/reindex') {
        built = true
        return jsonResponse({ ok: true, message: '已建立图谱：12 文件 / 34 符号' })
      }
      if (built) return jsonResponse(okBody())
      return jsonResponse(missingBody(), 404)
    })
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 未建立')
    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(buttonByText(dialog, '建立图谱')).toBeTruthy()

    await buttonByText(dialog, '建立图谱').props.onClick()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
    expect(toneOf(tree)).toBe('ok')
    const after = dialogOf(tree)!
    expect(textOf(after)).toContain('已建立图谱：12 文件 / 34 符号')
    expect(buttonByText(after, '重建索引')).toBeTruthy()
    expect(buttons(after).map(textOf)).not.toContain('建立图谱')

    const posts = fetchMock.calls.filter((call) => call.url === API + '/reindex')
    expect(posts).toHaveLength(1)
    expect(JSON.parse(posts[0]!.init.body)).toEqual({ sessionId: 'session-1' })
  })

  it('建立图谱失败：显示失败原因、重读失败记录，胶囊变红并可再次尝试', async () => {
    const app = setup()
    let failed = false
    const failure = { failedAt: Date.now(), message: 'Error: 磁盘已满', source: 'tool' }
    const fetchMock = makeFetch((url) => {
      if (url === API + '/reindex') {
        failed = true
        return jsonResponse({ ok: false, message: '错误：磁盘已满' }, 500)
      }
      if (failed) return jsonResponse(missingBody({ message: '还没有索引', failure }), 404)
      return jsonResponse(missingBody(), 404)
    })
    app.sandbox.fetch = fetchMock.fn

    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, '建立图谱').props.onClick()
    tree = app.render()

    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    expect(toneOf(tree)).toBe('danger')
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('错误：磁盘已满')
    expect(textOf(dialog)).toContain('最近失败原因')
    expect(textOf(dialog)).toContain('Error: 磁盘已满')
    expect(textOf(dialog)).toContain('工具调用')
    expect(buttonByText(dialog, '建立图谱').props.disabled).toBe(false)
  })
})

describe('界面语言与官方 locale', () => {
  it('向官方 locale 注册 zh/en 字典，并只在注册成功时声明 locale 命名空间', () => {
    const app = setup()
    expect(app.module.inject).toEqual(['slots', 'locale'])
    expect(app.params.locale).toBe('dsh-plugin-codegraph.panel')
    expect(app.localeEffectCalls).toEqual(['codegraph: panel locale'])
    expect(app.warnings).toEqual([])
    const dictionaries = app.localeDictionaries.get('dsh-plugin-codegraph.panel')
    expect(Object.keys(dictionaries).sort()).toEqual(['en', 'zh'])
    expect(dictionaries.zh['dialog.title']).toBe('代码图谱')
    expect(dictionaries.en['dialog.title']).toBe('Codegraph')
    expect(dictionaries.en['panel.stateMissing']).toContain('codegraph_index')
    expect(app.localeCleanups).toHaveLength(1)
    app.localeCleanups[0]()
    expect(app.localeDictionaries.size).toBe(0)
  })

  it('把 locale 声明为必需依赖：服务尚未激活时由 Cordis 等待，不提前注册无 t 的入口', () => {
    const app = setup({ locale: null })
    expect(app.module.inject).toEqual(['slots', 'locale'])
    // harness 按 Cordis 语义跳过未满足依赖的 apply：没有提前调用 injection/effect/register。
    expect(app.injectCalls).toEqual([])
    expect(app.registerCalls).toEqual([])
    expect(app.localeEffectCalls).toEqual([])
    expect(app.warnings).toEqual([])
  })

  it('locale 注册失败只记录警告，入口仍注册并回退英文', async () => {
    const app = setup({ localeRegisterThrows: true })
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody())).fn
    expect(app.warnings).toHaveLength(1)
    expect(String(app.warnings[0]![0])).toContain('注册 panel 本地化字典失败')
    expect(app.params.locale).toBeUndefined()
    expect(app.localeDictionaries.size).toBe(0)
    const tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('Codegraph: 34 symbols')
  })

  it('zh 与 en 即时切换：胶囊和已打开的弹层重译，内容不变时 portal 仍复用', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() =>
      jsonResponse(okBody(RICH_STATUS, { staleFileCount: 3 })),
    ).fn
    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号 · 3 文件待更新')
    tree = await openPanel(app, tree)
    expect(app.portalCalls).toHaveLength(2)
    expect(dialogOf(tree)!.props['aria-label']).toBe('代码图谱')
    expect(buttonByText(dialogOf(tree)!, '重建索引')).toBeTruthy()

    app.setLocale('en')
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('Codegraph: 34 symbols · 3 files stale')
    expect(dialogOf(tree)!.props['aria-label']).toBe('Codegraph')
    expect(textOf(dialogOf(tree)!)).toContain('Session workspace')
    expect(buttonByText(dialogOf(tree)!, 'Rebuild index')).toBeTruthy()
    expect(textOf(dialogOf(tree)!)).not.toContain('重建索引')
    expect(app.portalCalls).toHaveLength(3)

    tree = app.render()
    expect(app.portalCalls).toHaveLength(3)

    app.setLocale('zh')
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('图谱 34 符号 · 3 文件待更新')
    expect(dialogOf(tree)!.props['aria-label']).toBe('代码图谱')
    expect(buttonByText(dialogOf(tree)!, '重建索引')).toBeTruthy()
    expect(app.portalCalls).toHaveLength(4)
  })

  it('英文弹层覆盖全部统计、单数待更新文件、引擎回退原因和失败来源', async () => {
    const app = setup({ locale: 'en' })
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody(RICH_STATUS, { staleFileCount: 1 }))).fn
    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('Codegraph: 34 symbols · 1 file stale')
    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    const text = textOf(dialog)
    for (const expected of [
      'Codegraph', 'Session workspace', 'Workspace', 'Files 12', 'Symbols 34', 'Edges 56',
      'Unresolved 7', 'Likely internal gaps 2', 'Generated files skipped 3', 'Stale files 1',
      'Extraction engine auto → mixed', 'Rust extraction 4', 'JS fallback 3',
      'Fallback reasons Native addon unavailable 1 · Invalid response 2',
      'Languages typescript 9 javascript 3', 'Rebuild index',
    ]) expect(text).toContain(expected)

    const failed = setup({ locale: 'en' })
    const failure = { failedAt: STATUS.indexedAt + 60_000, message: 'Error: disk full', source: 'auto' }
    failed.sandbox.fetch = makeFetch(() => jsonResponse(okBody(STATUS, { failure }))).fn
    let failedTree = await boot(failed)
    expect(textOf(pillOf(failedTree))).toBe('Codegraph: failed')
    failedTree = await openPanel(failed, failedTree)
    expect(textOf(dialogOf(failedTree)!)).toContain('Latest failure')
    expect(textOf(dialogOf(failedTree)!)).toContain('Diagnostic: Error: disk full')
    expect(textOf(dialogOf(failedTree)!)).toContain('Automatic indexing')
  })

  it('英文界面优先使用服务端 messageKey 与参数，中文旧 message 不再显示，诊断独立保留', async () => {
    const app = setup({ locale: 'en' })
    app.sandbox.fetch = makeFetch(() => jsonResponse({
      ok: false, root: '/tmp/ws', reason: 'missing', failure: null,
      message: '这个旧中文消息不应显示', messageKey: 'panel.stateMissing', messageParams: { ignored: true },
      diagnostic: 'EACCES',
    }, 500)).fn
    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('Codegraph: not built')
    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain('This workspace has no index yet; run codegraph_index first')
    expect(textOf(dialog)).toContain('Diagnostic: EACCES')
    expect(textOf(dialog)).not.toContain('这个旧中文消息不应显示')
    expect(buttonByText(dialog, 'Build graph')).toBeTruthy()
  })

  it.each([
    ['missing', missingBody(), 'Codegraph: not built', 'This workspace has no index yet; run codegraph_index first', 'Build graph'],
    ['legacy', { ok: false, root: '/tmp/ws', reason: 'legacy', failure: null, message: '这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建' }, 'Codegraph: not built', 'This workspace has a legacy index with no status summary; run codegraph_index to rebuild it', 'Build graph'],
    ['unreadable', { ok: false, root: '/tmp/ws', reason: 'unreadable', failure: null, message: '索引状态文件无法解析，先跑一次 codegraph_index 重建' }, 'Codegraph: failed', 'The index status file could not be read; run codegraph_index to rebuild it', 'Rebuild index'],
  ])('英文界面仍能本地化旧宿主无 messageKey 的 %s 响应', async (reason, body, pillLabel, message, actionLabel) => {
    const app = setup({ locale: 'en' })
    app.sandbox.fetch = makeFetch(() => jsonResponse(body, 404)).fn
    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe(pillLabel)
    tree = await openPanel(app, tree)
    const dialog = dialogOf(tree)!
    expect(textOf(dialog)).toContain(message)
    expect(textOf(dialog)).not.toContain(reason === 'unreadable' ? '索引状态文件无法解析' : '这个工作区')
    expect(buttonByText(dialog, actionLabel)).toBeTruthy()
  })

  it('服务端带键的 reindex 失败响应：英文主句可重译，诊断保留，旧中文 message 不显示', async () => {
    const app = setup({ locale: 'en' })
    let failed = false
    const failure = { failedAt: STATUS.indexedAt + 60_000, message: 'Error: disk full', source: 'auto' }
    app.sandbox.fetch = makeFetch((url) => {
      if (url === API + '/reindex') {
        failed = true
        return jsonResponse({
          ok: false, message: '中文服务端错误不应显示', messageKey: 'panel.reindexFailed',
          diagnostic: 'Error: EACCES',
        }, 500)
      }
      return jsonResponse(failed ? okBody(STATUS, { failure }) : okBody())
    }).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, 'Rebuild index').props.onClick()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('Codegraph: failed')
    let dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain('Rebuild failed')
    expect(dialogText).toContain('Diagnostic: Error: EACCES')
    expect(dialogText).not.toContain('中文服务端错误不应显示')
    expect(buttonByText(dialogOf(tree)!, 'Rebuild index').props.disabled).toBe(false)

    app.setLocale('zh')
    tree = app.render()
    dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain('索引重建失败')
    expect(dialogText).toContain('诊断：Error: EACCES')
    expect(dialogText).not.toContain('中文服务端错误不应显示')
  })

  it('服务端带键的 reindex 成功响应按参数本地化，切换语言后通知重译', async () => {
    const app = setup({ locale: 'en' })
    let built = false
    app.sandbox.fetch = makeFetch((url) => {
      if (url === API + '/reindex') {
        built = true
        return jsonResponse({
          ok: true, message: '旧中文通知不应显示', messageKey: 'panel.reindexSuccess',
          messageParams: { files: 12, nodes: 50 },
        })
      }
      return jsonResponse(built ? okBody({ ...STATUS, nodeCount: 50 }) : okBody())
    }).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, 'Rebuild index').props.onClick()
    tree = app.render()
    expect(textOf(pillOf(tree))).toBe('Codegraph: 50 symbols')
    let dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain('Rebuilt: 12 files / 50 symbols')
    expect(dialogText).not.toContain('旧中文通知不应显示')

    app.setLocale('zh')
    tree = app.render()
    dialogText = textOf(dialogOf(tree)!)
    expect(dialogText).toContain('已重建：12 文件 / 50 符号')
    expect(dialogText).not.toContain('旧中文通知不应显示')
  })

  it('旧宿主固定中文的重建成功响应在英文界面解析数字并本地化', async () => {
    const app = setup({ locale: 'en' })
    let built = false
    app.sandbox.fetch = makeFetch((url) => {
      if (url === API + '/reindex') {
        built = true
        return jsonResponse({ ok: true, message: '已重建：12 文件 / 50 符号' })
      }
      return jsonResponse(built ? okBody({ ...STATUS, nodeCount: 50 }) : okBody())
    }).fn
    let tree = await boot(app)
    tree = await openPanel(app, tree)
    await buttonByText(dialogOf(tree)!, 'Rebuild index').props.onClick()
    tree = app.render()
    expect(textOf(dialogOf(tree)!)).toContain('Rebuilt: 12 files / 50 symbols')
  })

  it('非 zh 的其他语言回退字典中的英文文案', async () => {
    const app = setup({ locale: 'fr' })
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody())).fn
    const tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('Codegraph: 34 symbols')
  })
})
const SCOPE = {
  kind: 'graph',
  graphId: 'g-0123456789abcdef0123456789abcdef',
  legacy: false,
  partial: false,
  roots: [{ rootId: 'r-1', label: 'ws', path: '/tmp/ws', coverage: 'indexed', filesIndexed: 12 }],
}

const ACTIVITY = {
  totalCalls: 2,
  queryCalls: 1,
  indexCalls: 1,
  failedCalls: 0,
  inFlightCalls: 0,
  lastCallAt: Date.UTC(2026, 11, 30, 1, 30),
  lastTool: 'codegraph_index',
  lastOperation: 'index',
  calls: [
    {
      id: 2, tool: 'codegraph_index', operation: 'index', subject: '/tmp/ws',
      startedAt: Date.UTC(2026, 11, 30, 1, 30), durationMs: 42, ok: true,
      background: true, status: 'started',
    },
    {
      id: 1, tool: 'codegraph', operation: 'explain', subject: 'writeGraph',
      startedAt: Date.UTC(2026, 11, 30, 1, 29), durationMs: 8, ok: true,
      background: false, status: 'completed',
    },
  ],
}

const ZERO_ACTIVITY = {
  totalCalls: 0, queryCalls: 0, indexCalls: 0, failedCalls: 0, inFlightCalls: 0,
  lastCallAt: null, lastTool: null, lastOperation: null, calls: [],
}

describe('会话「图谱上下文」看板', () => {
  it('在 conversation.view 注册并显示工作区图谱指标、监听状态与真实调用记录', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody(RICH_STATUS, {
      scope: SCOPE,
      root: '/tmp/ws',
      activity: ACTIVITY,
      watch: { watching: true, at: Date.UTC(2026, 11, 30, 1, 30) },
    }))).fn
    let tree = await bootView(app)
    expect(app.injectCalls).toEqual(['conversation.composer.dock', 'conversation.view'])
    expect(app.viewParams).toMatchObject({ name: 'conversation.view', id: 'codegraph', order: 31 })
    expect(app.viewParams.locale).toBe('dsh-plugin-codegraph.panel')
    expect(app.viewParams.label()).toBe('图谱上下文')
    const text = textOf(tree)
    expect(text).toContain('代码图谱上下文')
    expect(text).toContain('已建立')
    expect(text).toContain('文件')
    expect(text).toContain('12')
    expect(text).toContain('符号')
    expect(text).toContain('34')
    expect(text).toContain('边')
    expect(text).toContain('56')
    expect(text).toContain('未解析')
    expect(text).toContain('typescript 9')
    expect(text).toContain('g-0123456789abcdef0123456789abcdef')
    expect(text).toContain('[ws] /tmp/ws · 已索引 · 12')
    expect(text).toContain('监听中')
    expect(text).toContain('会话调用状态')
    expect(text).toContain('调用总数')
    expect(text).toContain('codegraph 查询')
    expect(text).toContain('codegraph_index 建图')
    expect(text).toContain('codegraph explain · writeGraph')
    expect(text).toContain('codegraph_index index · /tmp/ws')
    expect(text).toContain('后台任务')
    expect(text).toContain('成功')
    expect(text).not.toContain('本会话尚未调用 codegraph 或 codegraph_index')

    app.setLocale('en')
    tree = app.renderView()
    expect(app.viewParams.label()).toBe('Codegraph context')
    expect(textOf(tree)).toContain('Codegraph context')
    expect(textOf(tree)).toContain('Session tool calls')
    expect(textOf(pillOf(await boot(app)))).toBe('Codegraph: 34 symbols')
  })

  it('刷新状态重新读取会话 /state 并显示更新结果', async () => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse(okBody(
      { ...STATUS, nodeCount: 50 },
      { scope: SCOPE, root: '/tmp/ws', activity: ACTIVITY },
    )))
    app.sandbox.fetch = fetchMock.fn
    let tree = await bootView(app)
    await buttonByText(tree, '刷新状态').props.onClick()
    tree = app.renderView()
    expect(fetchMock.calls.filter((call) => call.url.includes('/state')).length).toBe(2)
    expect(textOf(tree)).toContain('50')
    expect(textOf(tree)).toContain('状态已刷新')
  })

  it('重建图谱通过 sessionId 调用 /reindex 并刷新全部统计', async () => {
    const app = setup()
    let built = false
    app.sandbox.fetch = makeFetch((url, init) => {
      if (url === API + '/reindex') {
        built = true
        expect(init.method).toBe('POST')
        expect(JSON.parse(init.body)).toEqual({ sessionId: 'session-1' })
        return jsonResponse({
          ok: true, message: '旧中文通知不应显示', messageKey: 'panel.reindexSuccess',
          messageParams: { files: 12, nodes: 50 },
        })
      }
      return jsonResponse(okBody(
        built ? { ...STATUS, nodeCount: 50 } : STATUS,
        { scope: SCOPE, root: '/tmp/ws', activity: ACTIVITY },
      ))
    }).fn
    let tree = await bootView(app)
    await buttonByText(tree, '重建索引').props.onClick()
    tree = app.renderView()
    expect(built).toBe(true)
    expect(textOf(tree)).toContain('已重建：12 文件 / 50 符号')
    expect(textOf(tree)).not.toContain('旧中文通知不应显示')
    expect(textOf(tree)).toContain('50')
  })

  it('未建图时提供建立入口，并明确显示本会话尚未调用工具', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse({
      ok: true,
      root: '/tmp/ws',
      scope: {
        ...SCOPE,
        partial: false,
        roots: [{ rootId: 'r-1', label: 'ws', path: '/tmp/ws', coverage: 'unindexed' }],
      },
      indexed: false,
      status: null,
      staleFileCount: null,
      staleFileCountTruncated: false,
      failure: null,
      watch: null,
      activity: ZERO_ACTIVITY,
    })).fn
    const tree = await bootView(app)
    const text = textOf(tree)
    expect(text).toContain('未建立')
    expect(text).toContain('[ws] /tmp/ws · 未索引')
    expect(text).toContain('本会话尚未调用 codegraph 或 codegraph_index')
    expect(buttonByText(tree, '建立图谱')).toBeTruthy()
  })

  it('旧宿主未提供调用统计时明确说明不可用，而不是编造零次调用', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws' }))).fn
    const tree = await bootView(app)
    const text = textOf(tree)
    expect(text).toContain('宿主版本未提供调用统计')
    expect(text).not.toContain('本会话尚未调用 codegraph 或 codegraph_index')
  })
})

function statValue(tree: any, label: string): string | undefined {
  const row = findAll(tree, (el) =>
    el.type === 'div'
    && el.children.length === 2
    && el.children[0]?.type === 'span'
    && el.children[1]?.type === 'span'
    && textOf(el.children[0]) === label,
  )[0]
  return row ? textOf(row.children[1]) : undefined
}

function boardStateLabel(tree: any): string | undefined {
  const row = findAll(tree, (el) =>
    el.type === 'div'
    && el.children.length === 2
    && el.children[0]?.type === 'span'
    && el.children[0]?.props?.style?.borderRadius === '50%'
    && typeof el.children[1] === 'string',
  )[0]
  return row ? textOf(row) : undefined
}

describe('面板状态一致性、可访问性与自动刷新', () => {
  it('胶囊与看板对未建图、正常、待更新、失败和会话不可用给出一致的色值及中英文标签', async () => {
    const failure = {
      source: 'auto', failedAt: Date.UTC(2026, 10, 3, 2, 0), message: 'disk full',
    }
    const failedBody = {
      ok: false, root: '/tmp/ws', reason: 'missing', message: '工作区还没有构建图谱', failure,
    }
    const cases: Array<{
      name: string
      response: () => any
      tone: string
      dock: string
      board: string
    }> = [
      {
        name: 'notBuilt',
        response: () => jsonResponse({ ok: true, root: '/tmp/ws', scope: SCOPE, indexed: false, status: null, staleFileCount: null, staleFileCountTruncated: false, failure: null }),
        tone: 'muted', dock: '图谱 未建立', board: '未建立',
      },
      {
        name: 'ready',
        response: () => jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws' })),
        tone: 'ok', dock: '图谱 34 符号', board: '已建立',
      },
      {
        name: 'stale',
        response: () => jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws', staleFileCount: 3, staleFileCountTruncated: true })),
        tone: 'warn', dock: '图谱 34 符号 · ≥3 文件待更新', board: '已建立',
      },
      {
        name: 'failure',
        response: () => jsonResponse(failedBody, 404),
        tone: 'danger', dock: '图谱 失败', board: '异常',
      },
      {
        name: 'sessionUnavailable',
        response: () => jsonResponse({ ok: false, messageKey: 'panel.sessionUnavailable' }, 404),
        tone: 'danger', dock: '图谱 失败', board: '异常',
      },
    ]
    for (const locale of ['zh', 'en'] as const) {
      for (const entry of cases) {
        const app = setup({ locale })
        app.sandbox.fetch = makeFetch(entry.response).fn
        const dockTree = await boot(app)
        const expectedDock = locale === 'zh' ? entry.dock : ({
          '图谱 未建立': 'Codegraph: not built',
          '图谱 34 符号': 'Codegraph: 34 symbols',
          '图谱 34 符号 · ≥3 文件待更新': 'Codegraph: 34 symbols · ≥3 files stale',
          '图谱 失败': 'Codegraph: failed',
        } as Record<string, string>)[entry.dock]
        const expectedBoard = locale === 'zh' ? entry.board : ({
          '未建立': 'Not built', '已建立': 'Ready', '异常': 'Error',
        } as Record<string, string>)[entry.board]
        expect(toneOf(dockTree), locale + ' ' + entry.name + ' dock tone').toBe(entry.tone)
        expect(textOf(pillOf(dockTree)), locale + ' ' + entry.name + ' dock label').toBe(expectedDock)
        const board = await bootView(app)
        expect(board.props['data-codegraph-state'], locale + ' ' + entry.name + ' board tone').toBe(entry.tone)
        expect(boardStateLabel(board), locale + ' ' + entry.name + ' board label').toBe(expectedBoard)
        app.unmount()
        app.unmount(app.viewParams.component)
      }

      const noWorkspace = setup({ locale, cwd: null })
      const idleFetch = makeFetch(() => jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws' })))
      noWorkspace.sandbox.fetch = idleFetch.fn
      const noWorkspaceTree = await boot(noWorkspace)
      expect(toneOf(noWorkspaceTree)).toBe('muted')
      expect(textOf(pillOf(noWorkspaceTree))).toBe(locale === 'zh' ? '图谱 未建立' : 'Codegraph: not built')
      expect(idleFetch.calls).toHaveLength(0)
      noWorkspace.unmount()

      const noSession = setup({ locale, sessionId: '' })
      const sessionFetch = makeFetch(() => jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws' })))
      noSession.sandbox.fetch = sessionFetch.fn
      const noSessionTree = await bootView(noSession)
      expect(noSessionTree.props['data-codegraph-state']).toBe('muted')
      expect(boardStateLabel(noSessionTree)).toBe(locale === 'zh' ? '当前会话不可用' : 'Current session is unavailable')
      expect(sessionFetch.calls).toHaveLength(0)
      noSession.unmount(noSession.viewComponent)
    }
  })

  it('胶囊仅在页面可见时轮询，focus/可见性变化按最小间隔节流，隐藏暂停，卸载清理计时器和监听器', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    try {
      const app = setup()
      let version = 34
      const fetchMock = makeFetch(() => jsonResponse(okBody({ ...STATUS, nodeCount: version }, { scope: SCOPE, root: '/tmp/ws' })))
      app.sandbox.fetch = fetchMock.fn
      let tree = app.render()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(1)
      expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
      expect(vi.getTimerCount()).toBe(1)

      version = 35
      await vi.advanceTimersByTimeAsync(30000)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(2)
      expect(textOf(pillOf(tree))).toBe('图谱 35 符号')

      app.window.dispatch('focus', {})
      await vi.advanceTimersByTimeAsync(4999)
      expect(fetchMock.calls).toHaveLength(2)
      version = 36
      await vi.advanceTimersByTimeAsync(1)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(3)
      expect(textOf(pillOf(tree))).toBe('图谱 36 符号')

      app.setVisibility('hidden')
      expect(vi.getTimerCount()).toBe(0)
      app.window.dispatch('focus', {})
      await vi.advanceTimersByTimeAsync(60000)
      expect(fetchMock.calls).toHaveLength(3)

      version = 37
      app.setVisibility('visible')
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(4)
      expect(textOf(pillOf(tree))).toBe('图谱 37 符号')
      expect(vi.getTimerCount()).toBe(1)
      expect(app.document.listenerCount('visibilitychange')).toBe(1)
      expect(app.window.listenerCount('focus')).toBe(1)

      app.unmount()
      expect(vi.getTimerCount()).toBe(0)
      expect(app.document.listenerCount('visibilitychange')).toBe(0)
      expect(app.window.listenerCount('focus')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('看板自动刷新遵守隐藏暂停与卸载清理，手动刷新显示真实数据截至时间并公告状态', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    try {
      const app = setup()
      let version = 34
      let holdRefresh = false
      let releaseRefresh: (() => void) | undefined
      let releaseRebuild: (() => void) | undefined
      let built = false
      const fetchMock = makeFetch(async (url: string) => {
        if (url === API + '/reindex') {
          await new Promise<void>((resolve) => { releaseRebuild = resolve })
          built = true
          return jsonResponse({ ok: true, message: 'rebuilt', messageKey: 'panel.reindexSuccess', messageParams: { files: 12, nodes: 50 } })
        }
        if (holdRefresh) {
          holdRefresh = false
          await new Promise<void>((resolve) => { releaseRefresh = resolve })
        }
        return jsonResponse(okBody({ ...STATUS, nodeCount: built ? 50 : version }, { scope: SCOPE, root: '/tmp/ws', activity: ACTIVITY }))
      })
      app.sandbox.fetch = fetchMock.fn
      let tree = app.renderView()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(1)
      expect(textOf(tree)).toContain('数据截至 21:45')
      expect(vi.getTimerCount()).toBe(1)

      version = 35
      await vi.advanceTimersByTimeAsync(30000)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(2)
      expect(textOf(tree)).toContain('数据截至 21:46')
      expect(statValue(tree, '符号')).toBe('35')

      app.setVisibility('hidden')
      expect(vi.getTimerCount()).toBe(0)
      app.window.dispatch('focus', {})
      await vi.advanceTimersByTimeAsync(60000)
      expect(fetchMock.calls).toHaveLength(2)

      version = 36
      app.setVisibility('visible')
      await vi.advanceTimersByTimeAsync(0)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(3)
      expect(statValue(tree, '符号')).toBe('36')
      expect(vi.getTimerCount()).toBe(1)

      holdRefresh = true
      const refreshing = buttonByText(tree, '刷新状态').props.onClick()
      tree = app.renderView()
      expect(buttonByText(tree, '刷新状态').props.disabled).toBe(true)
      expect(buttonByText(tree, '刷新状态').props['aria-busy']).toBe(true)
      releaseRefresh!()
      await refreshing
      tree = app.renderView()
      app.flushEffects()
      tree = app.renderView()
      expect(buttonByText(tree, '刷新状态').props.disabled).toBe(false)
      expect(buttonByText(tree, '刷新状态').props['aria-busy']).toBe(false)
      const updated = findAll(tree, (el) => el.props.role === 'status' && textOf(el).includes('状态已刷新'))[0]
      expect(updated).toBeTruthy()
      expect(updated!.props['aria-live']).toBe('polite')

      const rebuilding = buttonByText(tree, '重建索引').props.onClick()
      tree = app.renderView()
      app.flushEffects()
      tree = app.renderView()
      const busy = buttonByText(tree, '构建中…')
      expect(busy.props.disabled).toBe(true)
      expect(busy.props['aria-busy']).toBe(true)
      expect(tree.props['data-codegraph-state']).toBe('muted')
      expect(boardStateLabel(tree)).toBe('构建中')
      expect(textOf(tree)).toContain('索引重建同步进行；计时仅表示本页已等待的时间，不代表宿主进度。')
      await vi.advanceTimersByTimeAsync(1100)
      tree = app.renderView()
      expect(textOf(tree)).toContain('已用 1 秒')
      releaseRebuild!()
      await rebuilding
      tree = app.renderView()
      app.flushEffects()
      tree = app.renderView()
      expect(boardStateLabel(tree)).toBe('已建立')
      expect(textOf(tree)).toContain('已重建：12 文件 / 50 符号')
      expect(buttonByText(tree, '重建索引').props['aria-busy']).toBe(false)
      expect(app.document.listenerCount('visibilitychange')).toBe(1)
      expect(app.window.listenerCount('focus')).toBe(1)

      expect(vi.getTimerCount()).toBe(1)
      app.unmount(app.viewComponent)
      expect(app.document.listenerCount('visibilitychange')).toBe(0)
      expect(app.window.listenerCount('focus')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('弹层声明模态、打开聚焦并困住 Tab，Escape 关闭后焦点回到触发按钮且监听器清理', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody(RICH_STATUS, { scope: SCOPE, root: '/tmp/ws' }))).fn
    let tree = await boot(app)
    expect(dialogOf(tree)).toBeUndefined()
    await pillOf(tree).props.onClick()
    tree = app.render()
    app.flushEffects()
    let dialog = dialogOf(tree)!
    expect(dialog.props.role).toBe('dialog')
    expect(dialog.props['aria-modal']).toBe('true')
    expect(dialog.props.tabIndex).toBe(-1)
    expect(dialog.props.id).toBe(pillOf(tree).props['aria-controls'])
    const actionNode = app.nodeOf(buttonByText(dialog, '重建索引'))
    expect(actionNode._el.type).toBe('button')
    expect(app.document.activeElement).toBe(actionNode)

    const dialogNode = app.nodeOf(dialog)
    const second: any = { focus() { app.document.activeElement = second } }
    const originalQuery = dialogNode.querySelectorAll
    dialogNode.querySelectorAll = () => [actionNode, second]
    let prevented = 0
    const key = (value: string, shiftKey: boolean) => ({
      key: value, shiftKey, preventDefault() { prevented += 1 },
    })
    app.document.dispatch('keydown', key('Tab', true))
    expect(app.document.activeElement).toBe(second)
    expect(prevented).toBe(1)
    app.document.dispatch('keydown', key('Tab', false))
    expect(app.document.activeElement).toBe(actionNode)
    expect(prevented).toBe(2)
    // The first item's forward Tab is left to the browser's native next-item move.
    app.document.dispatch('keydown', key('Tab', false))
    expect(app.document.activeElement).toBe(actionNode)
    expect(prevented).toBe(2)
    app.document.activeElement = app.document.body
    app.document.dispatch('keydown', key('Tab', false))
    expect(app.document.activeElement).toBe(actionNode)
    expect(prevented).toBe(3)
    dialogNode.querySelectorAll = originalQuery

    app.document.dispatch('keydown', { key: 'Escape', preventDefault() {} })
    tree = app.render()
    app.flushEffects()
    expect(dialogOf(tree)).toBeUndefined()
    expect(app.document.activeElement).not.toBe(app.document.body)
    expect(app.document.activeElement._el.type).toBe('button')
    expect(app.document.activeElement._el.props['aria-haspopup']).toBe('dialog')
    expect(app.document.listenerCount('keydown')).toBe(0)
    expect(app.document.listenerCount('pointerdown')).toBe(0)
    app.unmount()
  })

  it('同步重建期间禁用按钮、aria-busy 为真，只显示真实等待秒数；成功用 polite status，失败用 alert', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    try {
      const app = setup()
      let releaseReindex: (() => void) | undefined
      let failNext = false
      let built = false
      const fetchMock = makeFetch(async (url: string) => {
        if (url === API + '/reindex') {
          if (failNext) {
            return jsonResponse({ ok: false, messageKey: 'panel.reindexFailed', diagnostic: 'Error: disk full' }, 500)
          }
          await new Promise<void>((resolve) => { releaseReindex = resolve })
          built = true
          return jsonResponse({ ok: true, message: 'rebuilt', messageKey: 'panel.reindexSuccess', messageParams: { files: 12, nodes: 50 } })
        }
        return jsonResponse(okBody(built ? { ...STATUS, nodeCount: 50 } : STATUS, { scope: SCOPE, root: '/tmp/ws', activity: ACTIVITY }))
      })
      app.sandbox.fetch = fetchMock.fn
      let tree = app.render()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      await pillOf(tree).props.onClick()
      tree = app.render()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      let dialog = dialogOf(tree)!
      expect(dialog.props['aria-modal']).toBe('true')
      expect(buttonByText(dialog, '重建索引').props['aria-busy']).toBe(false)

      const pending = buttonByText(dialog, '重建索引').props.onClick()
      tree = app.render()
      app.flushEffects()
      dialog = dialogOf(tree)!
      const busy = buttonByText(dialog, '构建中…')
      expect(busy.props.disabled).toBe(true)
      expect(busy.props['aria-busy']).toBe(true)
      expect(toneOf(tree)).toBe('muted')
      expect(textOf(pillOf(tree))).toBe('图谱 构建中…')
      expect(textOf(dialog)).toContain('索引重建同步进行；计时仅表示本页已等待的时间，不代表宿主进度。')
      expect(textOf(dialog)).not.toContain('%')
      await vi.advanceTimersByTimeAsync(2100)
      tree = app.render()
      dialog = dialogOf(tree)!
      expect(textOf(dialog)).toContain('已用 2 秒')
      expect(fetchMock.calls.filter((call) => call.url === API + '/reindex')).toHaveLength(1)
      releaseReindex!()
      await pending
      tree = app.render()
      app.flushEffects()
      tree = app.render()
      dialog = dialogOf(tree)!
      expect(textOf(pillOf(tree))).toBe('图谱 50 符号')
      const notice = findAll(dialog, (el) => el.props.role === 'status')[0]
      expect(notice).toBeTruthy()
      expect(notice!.props['aria-live']).toBe('polite')
      expect(textOf(notice!)).toContain('已重建：12 文件 / 50 符号')
      expect(buttonByText(dialog, '重建索引').props.disabled).toBe(false)
      expect(buttonByText(dialog, '重建索引').props['aria-busy']).toBe(false)

      failNext = true
      await buttonByText(dialog, '重建索引').props.onClick()
      tree = app.render()
      app.flushEffects()
      tree = app.render()
      dialog = dialogOf(tree)!
      const alert = findAll(dialog, (el) => el.props.role === 'alert')[0]
      expect(alert).toBeTruthy()
      expect(alert!.props['aria-atomic']).toBe('true')
      expect(textOf(alert!)).toContain('索引重建失败')
      expect(textOf(alert!)).toContain('Error: disk full')
      app.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('调用统计缺失的分类计数显示未知破折号而不是零，部分旧记录仍读取已有事实', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse(okBody(STATUS, {
      scope: SCOPE, root: '/tmp/ws',
      activity: { totalCalls: 3, queryCalls: 2, calls: [] },
    }))).fn
    const tree = await bootView(app)
    expect(statValue(tree, '调用总数')).toBe('3')
    expect(statValue(tree, 'codegraph 查询')).toBe('2')
    expect(statValue(tree, 'codegraph_index 建图')).toBe('—')
    expect(statValue(tree, '失败调用')).toBe('—')
    expect(statValue(tree, '进行中')).toBe('—')
    expect(textOf(tree)).not.toContain('本会话尚未调用 codegraph 或 codegraph_index')

    const zero = setup()
    zero.sandbox.fetch = makeFetch(() => jsonResponse(okBody(STATUS, {
      scope: SCOPE, root: '/tmp/ws',
      activity: { totalCalls: 0, calls: [] },
    }))).fn
    const zeroTree = await bootView(zero)
    expect(statValue(zeroTree, '调用总数')).toBe('0')
    expect(statValue(zeroTree, 'codegraph 查询')).toBe('—')
    expect(statValue(zeroTree, 'codegraph_index 建图')).toBe('—')
    expect(statValue(zeroTree, '失败调用')).toBe('—')
    expect(statValue(zeroTree, '进行中')).toBe('—')
    expect(textOf(zeroTree)).toContain('本会话尚未调用 codegraph 或 codegraph_index')
  })

  it('胶囊首次读取失败不产生数据截至时间', async () => {
    const app = setup()
    const fetchMock = makeFetch(() => jsonResponse({
      ok: false, root: '/tmp/ws', reason: 'unreadable',
      message: '索引状态文件无法解析，先跑一次 codegraph_index 重建', failure: null,
    }, 500))
    app.sandbox.fetch = fetchMock.fn
    let tree = await boot(app)
    expect(textOf(pillOf(tree))).toBe('图谱 失败')
    tree = await openPanel(app, tree)
    const dialog = textOf(dialogOf(tree)!)
    expect(dialog).toContain('索引状态文件无法解析')
    expect(dialog).not.toContain('数据截至')
    expect(fetchMock.calls.length).toBeGreaterThanOrEqual(1)
  })

  it('看板首次读取失败不产生数据截至时间', async () => {
    const app = setup()
    app.sandbox.fetch = makeFetch(() => jsonResponse({
      ok: false, root: '/tmp/ws', reason: 'unreadable',
      message: '索引状态文件无法解析，先跑一次 codegraph_index 重建', failure: null,
    }, 500)).fn
    const tree = await bootView(app)
    const text = textOf(tree)
    expect(boardStateLabel(tree)).toBe('异常')
    expect(text).toContain('索引状态文件无法解析')
    expect(text).not.toContain('数据截至')
  })

  it('胶囊仅成功读取更新数据截至，成功后的失败轮询保留上次成功时间', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    try {
      const app = setup()
      let fail = false
      const fetchMock = makeFetch(() => fail
        ? jsonResponse({ ok: false, root: '/tmp/ws', reason: 'unreadable', message: '索引状态暂时不可读', failure: null }, 500)
        : jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws' })))
      app.sandbox.fetch = fetchMock.fn
      let tree = app.render()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(1)
      expect(textOf(dialogOf(tree))).not.toContain('数据截至')

      await pillOf(tree).props.onClick()
      tree = app.render()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(2)
      expect(textOf(dialogOf(tree)!)).toContain('数据截至 21:45')

      fail = true
      await vi.advanceTimersByTimeAsync(30000)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(3)
      expect(textOf(pillOf(tree))).toBe('图谱 失败')
      expect(textOf(dialogOf(tree)!)).toContain('索引状态文件无法解析')
      expect(textOf(dialogOf(tree)!)).toContain('数据截至 21:45')
      expect(textOf(dialogOf(tree)!)).not.toContain('数据截至 21:46')

      fail = false
      app.window.dispatch('focus', {})
      await vi.advanceTimersByTimeAsync(4999)
      expect(fetchMock.calls).toHaveLength(3)
      expect(textOf(dialogOf(tree)!)).toContain('数据截至 21:45')
      await vi.advanceTimersByTimeAsync(1)
      tree = app.render()
      expect(fetchMock.calls).toHaveLength(4)
      expect(textOf(pillOf(tree))).toBe('图谱 34 符号')
      expect(textOf(dialogOf(tree)!)).toContain('数据截至 21:46')
      expect(textOf(dialogOf(tree)!)).not.toContain('数据截至 21:45')

      app.unmount()
      expect(vi.getTimerCount()).toBe(0)
      expect(app.document.listenerCount('visibilitychange')).toBe(0)
      expect(app.window.listenerCount('focus')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('看板仅成功读取更新数据截至，成功后的失败轮询保留上次成功时间', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    try {
      const app = setup()
      let fail = false
      const fetchMock = makeFetch(() => fail
        ? jsonResponse({ ok: false, root: '/tmp/ws', reason: 'unreadable', message: '索引状态暂时不可读', failure: null }, 500)
        : jsonResponse(okBody(STATUS, { scope: SCOPE, root: '/tmp/ws', activity: ACTIVITY })))
      app.sandbox.fetch = fetchMock.fn
      let tree = app.renderView()
      app.flushEffects()
      await vi.advanceTimersByTimeAsync(0)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(1)
      expect(boardStateLabel(tree)).toBe('已建立')
      expect(textOf(tree)).toContain('数据截至 21:45')

      fail = true
      await vi.advanceTimersByTimeAsync(30000)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(2)
      expect(boardStateLabel(tree)).toBe('异常')
      expect(textOf(tree)).toContain('索引状态文件无法解析')
      expect(textOf(tree)).toContain('数据截至 21:45')
      expect(textOf(tree)).not.toContain('数据截至 21:46')

      fail = false
      app.window.dispatch('focus', {})
      await vi.advanceTimersByTimeAsync(4999)
      expect(fetchMock.calls).toHaveLength(2)
      tree = app.renderView()
      expect(textOf(tree)).toContain('数据截至 21:45')
      await vi.advanceTimersByTimeAsync(1)
      tree = app.renderView()
      expect(fetchMock.calls).toHaveLength(3)
      expect(boardStateLabel(tree)).toBe('已建立')
      expect(textOf(tree)).toContain('数据截至 21:46')
      expect(textOf(tree)).not.toContain('数据截至 21:45')

      app.unmount(app.viewComponent)
      expect(vi.getTimerCount()).toBe(0)
      expect(app.document.listenerCount('visibilitychange')).toBe(0)
      expect(app.window.listenerCount('focus')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
