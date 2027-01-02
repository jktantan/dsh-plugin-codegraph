import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

// Minimal, read-only VM harness for packages/panel/lib/client.js.
// It implements only the React hooks and DOM methods the panel touches.
const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = resolve(HERE, '../lib/client.js')
const SOURCE = readFileSync(CLIENT_PATH, 'utf8')

export type El = { type: any; props: Record<string, any>; children: any[] }
export function isEl(node: any): node is El {
  return !!node && typeof node === 'object' && 'type' in node && 'props' in node
}
export function walk(node: any, visit: (el: El) => void): void {
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (!isEl(node)) return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}
export function findAll(tree: any, pred: (el: El) => boolean): El[] {
  const out: El[] = []
  walk(tree, (el) => { if (pred(el)) out.push(el) })
  return out
}
export function textOf(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(' ')
  if (isEl(node)) return (node.children ?? []).map(textOf).filter(Boolean).join(' ')
  return ''
}
export function compact(text: string): string { return text.replace(/\s+/g, '') }
export function toneOf(tree: any): string | undefined {
  const anchor = findAll(tree, (el) => el.props['data-composer-stat'] === 'codegraph')[0]
  return anchor ? String(anchor.props['data-codegraph-state']) : undefined
}
export function anchorOf(tree: any): El | undefined {
  return findAll(tree, (el) => el.props['data-composer-stat'] === 'codegraph')[0]
}
export function pillButton(tree: any): El | undefined {
  return findAll(tree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'dialog')[0]
}
export function dialogOf(tree: any): El | undefined {
  return findAll(tree, (el) => el.props.role === 'dialog')[0]
}
export function dashboardOf(tree: any): El | undefined {
  return findAll(tree, (el) => el.props['data-codegraph-view'] === 'dashboard')[0]
}
export function buttonByText(tree: any, label: string): El | undefined {
  const wanted = compact(label)
  return findAll(tree, (el) => el.type === 'button' && compact(textOf(el)) === wanted)[0]
}

type HookStore = {
  hooks: any[]
  effectSlots: Array<{ deps: any[] | undefined; cleanup: (() => void) | undefined } | undefined>
  pendingEffects: Map<number, { effect: () => any; deps: any[] | undefined }>
  cursor: number
  refObjects: Set<any>
}

export interface SessionSeed { cwd?: string | null }
export interface ClientHarnessOptions { sessions: Record<string, SessionSeed> }

export function createClientHarness(options: ClientHarnessOptions) {
  const sessionState: any = { ids: Object.keys(options.sessions), byId: {}, phase: 'ready', projectionsBySession: {} }
  for (const [id, seed] of Object.entries(options.sessions)) {
    sessionState.byId[id] = seed.cwd === undefined || seed.cwd === null ? { id } : { id, cwd: seed.cwd }
  }
  const useSessions = (selector: (state: any) => any) => selector(sessionState)

  const warnings: any[][] = []
  const consoleSpy = { warn: (...args: any[]) => warnings.push(args), error: (...args: any[]) => warnings.push(args), log: () => {} }
  const portalCalls: Array<{ node: any; container: any }> = []
  const elementNodes = new WeakMap<any, any>()
  const docListeners = new Map<string, Set<(event: any) => void>>()
  const winListeners = new Map<string, Set<(event: any) => void>>()
  let activeStore: HookStore | undefined
  let doc: any

  function makeStore(): HookStore {
    return { hooks: [], effectSlots: [], pendingEffects: new Map(), cursor: 0, refObjects: new Set() }
  }
  function containsEl(root: any, target: any): boolean {
    if (root === target) return true
    if (!isEl(root)) return false
    return (root.children ?? []).some((child: any) => containsEl(child, target))
  }
  function nodeFor(element: any): any {
    const cached = elementNodes.get(element)
    if (cached) return cached
    const node: any = {
      _el: element,
      get tagName() { return String(element.type).toUpperCase() },
      get disabled() { return element.props.disabled === true },
      focus() { doc.activeElement = node },
      contains(target: any) {
        if (!target) return false
        if (target === node) return true
        return containsEl(element, target._el ?? target)
      },
      querySelectorAll() {
        const out: any[] = []
        walk(element, (el) => {
          const focusable = el.type === 'button' && el.props.disabled !== true
          if (focusable) out.push(nodeFor(el))
        })
        return out
      },
    }
    elementNodes.set(element, node)
    return node
  }
  function bindRefs(node: any): void {
    if (node === null || node === undefined || node === false) return
    if (Array.isArray(node)) { for (const child of node) bindRefs(child); return }
    if (!isEl(node)) return
    const ref = node.props.ref
    if (ref && typeof ref === 'object') ref.current = nodeFor(node)
    for (const child of node.children ?? []) bindRefs(child)
  }

  const React = {
    createElement(type: any, props: any, ...children: any[]) {
      const element = { type, props: props ?? {}, children }
      if (props && props.ref && typeof props.ref === 'object') activeStore?.refObjects.add(props.ref)
      return element
    },
    useState(initial: any) {
      const store = activeStore!
      const index = store.cursor++
      if (!(index in store.hooks)) store.hooks[index] = typeof initial === 'function' ? initial() : initial
      const set = (next: any) => {
        const previous = store.hooks[index]
        store.hooks[index] = typeof next === 'function' ? next(previous) : next
      }
      return [store.hooks[index], set]
    },
    useRef(initial: any) {
      const store = activeStore!
      const index = store.cursor++
      if (!(index in store.hooks)) store.hooks[index] = { current: initial }
      return store.hooks[index]
    },
    useEffect(effect: () => any, deps?: any[]) {
      const store = activeStore!
      const index = store.cursor++
      const previous = store.effectSlots[index]
      const previousDeps = previous ? previous.deps : undefined
      const same = !!previous && Array.isArray(previousDeps) && Array.isArray(deps) &&
        previousDeps.length === deps.length && deps.every((dep: any, i: number) => Object.is(dep, previousDeps[i]))
      if (!same) store.pendingEffects.set(index, { effect, deps })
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
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: any) { docListeners.get(type)?.delete(fn) },
    dispatch(type: string, event: any) { for (const fn of Array.from(docListeners.get(type) ?? [])) fn(event) },
    listenerCount(type: string) { return docListeners.get(type)?.size ?? 0 },
  }
  doc.activeElement = doc.body
  const loads: any[] = []
  const win: any = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener(type: string, fn: any) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: any) { winListeners.get(type)?.delete(fn) },
    dispatch(type: string, event: any) { for (const fn of Array.from(winListeners.get(type) ?? [])) fn(event) },
    listenerCount(type: string) { return winListeners.get(type)?.size ?? 0 },
    __ModuleLoader__: { load(spec: any) { loads.push(spec) } },
  }
  // Timers and Date delegate to the test realm so vi.useFakeTimers() controls the client code.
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
    // Browsers always provide AbortController; expose the host realm class to the VM so timeout aborts can be observed.
    AbortController: globalThis.AbortController,
    setTimeout: (...args: any[]) => (globalThis.setTimeout as any)(...args),
    clearTimeout: (...args: any[]) => (globalThis.clearTimeout as any)(...args),
    setInterval: (...args: any[]) => (globalThis.setInterval as any)(...args),
    clearInterval: (...args: any[]) => (globalThis.clearInterval as any)(...args),
  }
  runInNewContext(SOURCE, sandbox, { filename: CLIENT_PATH })
  if (loads.length !== 1) throw new Error('expected exactly one client module registration, got ' + loads.length)
  const spec = loads[0]
  const requireFn = (name: string) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error('unexpected module in client harness: ' + name)
  }
  const mod = spec.factory(requireFn)

  const registerCalls: Array<{ params: any; component: any }> = []
  const localeDictionaries = new Map<string, any>()
  const localeService = {
    register(namespace: string, dictionaries: any) {
      localeDictionaries.set(namespace, dictionaries)
      return () => { localeDictionaries.delete(namespace) }
    },
    bind(namespace: string) {
      return (key: string, params?: Record<string, any>) => {
        const dictionaries = localeDictionaries.get(namespace)
        if (!dictionaries) return key
        const english = dictionaries.en ?? {}
        const active = dictionaries.zh ?? english
        const template = Object.prototype.hasOwnProperty.call(active, key) ? active[key]
          : Object.prototype.hasOwnProperty.call(english, key) ? english[key] : key
        if (typeof template !== 'string') return key
        if (!params) return template
        return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match: string, name: string) =>
          Object.prototype.hasOwnProperty.call(params, name) && params[name] !== null && params[name] !== undefined ? String(params[name]) : match)
      }
    },
  }
  const ctx = {
    get(name: string) { return name === 'locale' ? localeService : undefined },
    effect(effect: () => any) { const cleanup = effect(); return () => { if (typeof cleanup === 'function') cleanup() } },
    slots: {
      inject(_name: string, factory: () => any) { return factory() },
      register(params: any, component: any) { registerCalls.push({ params, component }); return () => {} },
    },
  }
  mod.apply(ctx)

  type Kind = 'pill' | 'dashboard'
  function mount(kind: Kind, sessionId: string) {
    const registration = kind === 'pill'
      ? registerCalls.find((r) => r.params?.name === 'conversation.composer.dock')
      : registerCalls.find((r) => r.params?.name === 'conversation.view')
    if (!registration) throw new Error('slot registration missing for ' + kind)
    const store = makeStore()
    // The host may re-render the same component instance with a new sessionId prop (session switch).
    let currentSessionId = sessionId
    const handle = {
      kind, sessionId, registration, store, tree: null as any,
      setSessionId(next: string) { currentSessionId = next; handle.sessionId = next },
      render() {
        activeStore = store
        store.cursor = 0
        for (const ref of store.refObjects) ref.current = null
        const t = localeService.bind(registration.params.locale)
        handle.tree = registration.component({ sessionId: currentSessionId, useSessions, t })
        bindRefs(handle.tree)
        return handle.tree
      },
      flushEffects() {
        activeStore = store
        const batch = Array.from(store.pendingEffects.entries()).sort((a, b) => a[0] - b[0])
        store.pendingEffects.clear()
        for (const [index, entry] of batch) {
          const previous = store.effectSlots[index]
          if (previous && typeof previous.cleanup === 'function') previous.cleanup()
          const cleanup = entry.effect()
          store.effectSlots[index] = { deps: entry.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        }
      },
      unmount() {
        activeStore = store
        for (const slot of store.effectSlots) {
          if (slot && typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined }
        }
      },
      togglePill() {
        const button = pillButton(handle.tree)
        if (!button) throw new Error('pill toggle button missing')
        return button.props.onClick({})
      },
      clickButton(label: string) {
        const button = buttonByText(handle.tree, label)
        if (!button) throw new Error('button missing: ' + label)
        return button.props.onClick({})
      },
      text() { return compact(textOf(handle.tree)) },
    }
    return handle
  }

  return {
    spec, module: mod, sandbox, window: win, document: doc, sessionState, warnings, portalCalls, registerCalls,
    mount,
    setCwd(sessionId: string, cwd: string | null | undefined) {
      const entry = sessionState.byId[sessionId]
      if (cwd === null || cwd === undefined) delete entry.cwd
      else entry.cwd = cwd
    },
    setVisibility(state: 'visible' | 'hidden', dispatch = true) {
      doc.visibilityState = state
      if (dispatch) doc.dispatch('visibilitychange', {})
    },
    listeners(type: string) { return { document: doc.listenerCount(type), window: win.listenerCount(type) } },
  }
}

export interface FetchCall { url: string; init: any }
export function makeFetch(handler: (url: string, init?: any) => Promise<any>) {
  const calls: FetchCall[] = []
  const fn = async (url: string, init?: any) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return { fn, calls }
}
export function jsonResponse(body: any, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(() => setTimeout(resolve, 0), 0))
}
