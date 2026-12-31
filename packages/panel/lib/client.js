/**
 * @jktantan/dsh-plugin-codegraph-panel · 浏览器端入口：会话底部输入区统计行的图谱状态胶囊
 *
 * 本包没有构建步骤：宿主把客户端模块下发给浏览器，这里走 CJS factory 包装，靠宿主注入的
 * require 取 react / react-dom。入口挂在 conversation.composer.dock（与 token/命中率统计同一
 * 行），默认读取当前会话的 cwd，不再让用户手输目录，也不再注册设置页。
 *
 * 数据全走同源 /dsh-plugin-codegraph/api/*：打开弹层、切换工作区和点击刷新/建图时读取；
 * 仅在页面可见时低频轮询，并在 visibilitychange/focus 时按最小间隔节流刷新，页面隐藏即暂停并清理计时器。
 * 状态胶囊与弹层分离，弹层经 portal 挂到 document.body，避免被底部
 * 栏的 overflow 或层叠上下文裁掉。React 元素按显示所需的状态做记忆化，内容不变时不重复
 * 创建 portal；内容变化时重建，因此显示始终来自最新一次 /state 或 /reindex 的结果。
 */
window.__ModuleLoader__.load({
  id: "@jktantan/dsh-plugin-codegraph-panel",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const ReactDOM = require("react-dom");
    const h = React.createElement;
    const { useState, useRef, useEffect } = React;

    /** 宿主侧路由前缀；改这里要同步改 packages/tool/src/panel.ts */
    const API = "/dsh-plugin-codegraph/api";
    const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

    /** 宿主主题变量优先，取不到就退中性色 */
    const C = {
      primary: "var(--dsw-alias-label-primary, #1f2328)",
      secondary: "var(--dsw-alias-label-secondary, #57606a)",
      tertiary: "var(--dsw-alias-label-tertiary, #8c959f)",
      border: "var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12))",
      ok: "var(--dsw-alias-state-success-primary, #2e7d32)",
      warn: "var(--dsw-alias-state-warn-primary, #b26a00)",
      danger: "var(--dsw-alias-state-error-primary, #d9534f)",
      menu: "var(--dsw-specific-menu, #ffffff)",
      shadow: "var(--dsw-elevation-prominent, 0 8px 24px rgba(15, 23, 42, 0.18))",
    };

    /** 胶囊状态点颜色：与 data-codegraph-state 的 ok/warn/muted/danger 一一对应 */
    const STATE_COLOR = { ok: C.ok, warn: C.warn, muted: C.tertiary, danger: C.danger };
    const AUTO_REFRESH_POLL_MS = 30000;
    const AUTO_REFRESH_MIN_GAP_MS = 5000;
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    /** 字典命名空间由本包独占；宿主按 UI 语言实时选择 zh 或 en。 */
    const LOCALE_NAMESPACE = "dsh-plugin-codegraph.panel";

    /** 抽取引擎回退原因的展示顺序与本地化键 */
    const FALLBACK_REASONS = [
      ["disabled", "fallback.reason.disabled"],
      ["unavailable", "fallback.reason.unavailable"],
      ["callFailed", "fallback.reason.callFailed"],
      ["invalidResponse", "fallback.reason.invalidResponse"],
      ["declined", "fallback.reason.declined"],
      ["unsupportedLanguage", "fallback.reason.unsupportedLanguage"],
    ];

    /** 最近失败的来源标签 */
    const FAILURE_SOURCE = {
      auto: "failure.source.auto",
      tool: "failure.source.tool",
      watch: "failure.source.watch",
    };

    /** 面板文案的完整字典；模型面向的字符串不在此列，也不随 UI 语言变化。 */
    const DICTIONARIES = {
      zh: {
        "pill.notBuilt": "图谱 未建立",
        "pill.building": "图谱 构建中…",
        "pill.loading": "图谱 读取中…",
        "pill.failed": "图谱 失败",
        "pill.symbols.one": "图谱 {count} 符号",
        "pill.symbols.other": "图谱 {count} 符号",
        "pill.stale.one": " · {qualifier}{stale} 文件待更新",
        "pill.stale.other": " · {qualifier}{stale} 文件待更新",
        "dialog.title": "代码图谱",
        "dialog.caption": "会话工作区",
        "dialog.workspace": "当前工作区",
        "dialog.workspaceGraph": "工作区图谱 · {count} 个根",
        "dialog.partial": "部分覆盖：未索引或不可用的根未计入统计与遍历",
        "coverage.indexed": "已索引",
        "coverage.unindexed": "未索引",
        "coverage.unavailable": "不可用",
        "dialog.noWorkspace": "没有工作区",
        "dialog.loading": "正在读取索引状态…",
        "dialog.building": "正在构建图谱…",
        "dialog.elapsed": "已用 {seconds} 秒",
        "dialog.rebuildElapsedNote": "索引重建同步进行；计时仅表示本页已等待的时间，不代表宿主进度。",
        "status.asOf": "数据截至 {time}",
        "dashboard.stateBuilding": "构建中",
        "dialog.failureTitle": "最近失败原因",
        "action.refresh": "重建索引",
        "action.build": "建立图谱",
        "action.building": "构建中…",
        "aria.viewStatus": "查看代码图谱状态",
        "stats.indexedAt": "索引时间",
        "stats.files": "文件",
        "stats.symbols": "符号",
        "stats.edges": "边",
        "stats.unresolved": "未解析",
        "stats.internalGaps": "疑似内部缺口",
        "stats.minified": "跳过生成文件",
        "stats.stale": "待更新文件",
        "stats.engine": "抽取引擎",
        "stats.rustExtraction": "Rust 抽取",
        "stats.jsFallback": "JS 回退",
        "stats.fallbackReasons": "回退原因",
        "stats.languages": "语言分布",
        "fallback.reason.disabled": "已禁用",
        "fallback.reason.unavailable": "原生不可用",
        "fallback.reason.callFailed": "调用失败",
        "fallback.reason.invalidResponse": "响应无效",
        "fallback.reason.declined": "解析拒绝",
        "fallback.reason.unsupportedLanguage": "不支持的语言",
        "failure.source.auto": "自动索引",
        "failure.source.tool": "工具调用",
        "failure.source.watch": "文件监听",
        "error.requestFailed": "请求失败：{detail}",
        "error.noStatusResponse": "宿主没有返回索引状态",
        "error.httpStatus": "HTTP {status}",
        "error.noRebuildResult": "宿主没有返回重建结果",
        "error.diagnostic": "诊断：{detail}",
        "notice.updated": "索引已更新",
        "panel.unknownEndpoint": "未知的面板接口",
        "panel.requestFailed": "面板请求失败",
        "panel.invalidRoot": "root 必须是一个存在的绝对路径",
        "panel.sessionUnavailable": "会话不存在或当前进程无法访问该会话",
        "panel.sessionTooLarge": "会话工作区包含的根目录过多（最多 {maxWorkspaceRoots} 个）",
        "panel.rootSessionConflict": "root 与 sessionId 只能提供一个",
        "panel.stateUnreadable": "索引状态文件无法解析，先跑一次 codegraph_index 重建",
        "panel.stateLegacy": "这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建",
        "panel.stateMissing": "这个工作区还没有索引，先跑一次 codegraph_index",
        "panel.reindexBusy": "这个工作区正在重建",
        "panel.reindexSuccess": "已重建：{files} 文件 / {nodes} 符号",
        "panel.reindexFailed": "索引重建失败",
        "panel.bodyTooLarge": "请求体过大",
        "panel.bodyInvalidJson": "请求体不是合法 JSON",
        "tab.context": "图谱上下文",
        "dashboard.title": "代码图谱上下文",
        "dashboard.caption": "当前会话的图谱与工具调用状态",
        "dashboard.noSession": "当前会话不可用",
        "dashboard.loading": "正在读取状态…",
        "dashboard.graph": "图谱状态",
        "dashboard.activity": "会话调用状态",
        "dashboard.workspace": "工作区",
        "dashboard.noWorkspace": "没有可用的会话工作区",
        "dashboard.graphId": "图谱 ID",
        "dashboard.roots": "根目录",
        "dashboard.partial": "部分覆盖：存在未索引或不可用的根",
        "dashboard.watch": "文件监听",
        "dashboard.watchOn": "监听中",
        "dashboard.watchOff": "未监听",
        "dashboard.watchDegraded": "监听已停止（{code}）",
        "dashboard.watchAt": "状态时间",
        "dashboard.stateReady": "已建立",
        "dashboard.stateNotBuilt": "未建立",
        "dashboard.stateLoading": "读取中",
        "dashboard.stateError": "异常",
        "dashboard.lastCall": "最近调用",
        "dashboard.totalCalls": "调用总数",
        "dashboard.queryCalls": "codegraph 查询",
        "dashboard.indexCalls": "codegraph_index 建图",
        "dashboard.failedCalls": "失败调用",
        "dashboard.inFlightCalls": "进行中",
        "dashboard.noCalls": "本会话尚未调用 codegraph 或 codegraph_index",
        "dashboard.callsTitle": "最近调用记录",
        "dashboard.callSuccess": "成功",
        "dashboard.callFailed": "失败",
        "dashboard.callRunning": "进行中",
        "dashboard.background": "后台任务",
        "dashboard.duration": "{ms} ms",
        "dashboard.activityUnavailable": "宿主版本未提供调用统计",
        "dashboard.activityNote": "只统计真正执行过的工具调用，不包含面板读取与刷新。",
        "dashboard.refreshStatus": "刷新状态",
        "dashboard.updated": "状态已刷新",
        "dashboard.errorTitle": "状态读取失败",
      },
      en: {
        "pill.notBuilt": "Codegraph: not built",
        "pill.building": "Codegraph: building…",
        "pill.loading": "Codegraph: loading…",
        "pill.failed": "Codegraph: failed",
        "pill.symbols.one": "Codegraph: {count} symbol",
        "pill.symbols.other": "Codegraph: {count} symbols",
        "pill.stale.one": " · {qualifier}{stale} file stale",
        "pill.stale.other": " · {qualifier}{stale} files stale",
        "dialog.title": "Codegraph",
        "dialog.caption": "Session workspace",
        "dialog.workspace": "Workspace",
        "dialog.workspaceGraph": "Workspace graph · {count} root(s)",
        "dialog.partial": "Partial coverage: unindexed or unavailable roots are omitted from totals and walks",
        "coverage.indexed": "indexed",
        "coverage.unindexed": "not indexed",
        "coverage.unavailable": "unavailable",
        "dialog.noWorkspace": "No workspace",
        "dialog.loading": "Reading index status…",
        "dialog.building": "Building graph…",
        "dialog.elapsed": "{seconds}s elapsed",
        "dialog.rebuildElapsedNote": "Index rebuild runs synchronously; the timer only shows how long this page has waited, not host progress.",
        "status.asOf": "Data as of {time}",
        "dashboard.stateBuilding": "Building",
        "dialog.failureTitle": "Latest failure",
        "action.refresh": "Rebuild index",
        "action.build": "Build graph",
        "action.building": "Building…",
        "aria.viewStatus": "View Codegraph status",
        "stats.indexedAt": "Indexed at",
        "stats.files": "Files",
        "stats.symbols": "Symbols",
        "stats.edges": "Edges",
        "stats.unresolved": "Unresolved",
        "stats.internalGaps": "Likely internal gaps",
        "stats.minified": "Generated files skipped",
        "stats.stale": "Stale files",
        "stats.engine": "Extraction engine",
        "stats.rustExtraction": "Rust extraction",
        "stats.jsFallback": "JS fallback",
        "stats.fallbackReasons": "Fallback reasons",
        "stats.languages": "Languages",
        "fallback.reason.disabled": "Disabled",
        "fallback.reason.unavailable": "Native addon unavailable",
        "fallback.reason.callFailed": "Call failed",
        "fallback.reason.invalidResponse": "Invalid response",
        "fallback.reason.declined": "Parse declined",
        "fallback.reason.unsupportedLanguage": "Unsupported language",
        "failure.source.auto": "Automatic indexing",
        "failure.source.tool": "Tool call",
        "failure.source.watch": "File watcher",
        "error.requestFailed": "Request failed: {detail}",
        "error.noStatusResponse": "The host did not return index status",
        "error.httpStatus": "HTTP {status}",
        "error.noRebuildResult": "The host did not return a rebuild result",
        "error.diagnostic": "Diagnostic: {detail}",
        "notice.updated": "Index updated",
        "panel.unknownEndpoint": "Unknown panel endpoint",
        "panel.requestFailed": "Panel request failed",
        "panel.invalidRoot": "root must be an existing absolute path",
        "panel.sessionUnavailable": "The session does not exist or is not accessible in this process",
        "panel.sessionTooLarge": "The session workspace has too many roots (limit: {maxWorkspaceRoots})",
        "panel.rootSessionConflict": "Provide either root or sessionId, not both",
        "panel.stateUnreadable": "The index status file could not be read; run codegraph_index to rebuild it",
        "panel.stateLegacy": "This workspace has a legacy index with no status summary; run codegraph_index to rebuild it",
        "panel.stateMissing": "This workspace has no index yet; run codegraph_index first",
        "panel.reindexBusy": "This workspace is already being rebuilt",
        "panel.reindexSuccess": "Rebuilt: {files} files / {nodes} symbols",
        "panel.reindexFailed": "Rebuild failed",
        "panel.bodyTooLarge": "Request body is too large",
        "panel.bodyInvalidJson": "Request body is not valid JSON",
        "tab.context": "Codegraph context",
        "dashboard.title": "Codegraph context",
        "dashboard.caption": "Graph and tool-call status for the current session",
        "dashboard.noSession": "Current session is unavailable",
        "dashboard.loading": "Reading status…",
        "dashboard.graph": "Graph status",
        "dashboard.activity": "Session tool calls",
        "dashboard.workspace": "Workspace",
        "dashboard.noWorkspace": "No session workspace",
        "dashboard.graphId": "Graph ID",
        "dashboard.roots": "Roots",
        "dashboard.partial": "Partial coverage: some roots are unindexed or unavailable",
        "dashboard.watch": "File watcher",
        "dashboard.watchOn": "Watching",
        "dashboard.watchOff": "Not watching",
        "dashboard.watchDegraded": "Watcher stopped ({code})",
        "dashboard.watchAt": "State time",
        "dashboard.stateReady": "Ready",
        "dashboard.stateNotBuilt": "Not built",
        "dashboard.stateLoading": "Loading",
        "dashboard.stateError": "Error",
        "dashboard.lastCall": "Last call",
        "dashboard.totalCalls": "Total calls",
        "dashboard.queryCalls": "codegraph queries",
        "dashboard.indexCalls": "codegraph_index builds",
        "dashboard.failedCalls": "Failed calls",
        "dashboard.inFlightCalls": "In flight",
        "dashboard.noCalls": "No codegraph or codegraph_index calls in this session yet",
        "dashboard.callsTitle": "Recent calls",
        "dashboard.callSuccess": "OK",
        "dashboard.callFailed": "Failed",
        "dashboard.callRunning": "Running",
        "dashboard.background": "background",
        "dashboard.duration": "{ms} ms",
        "dashboard.activityUnavailable": "Call statistics are not available from this host",
        "dashboard.activityNote": "Counts only tool calls that actually executed; panel reads and refreshes are excluded.",
        "dashboard.refreshStatus": "Refresh status",
        "dashboard.updated": "Status refreshed",
        "dashboard.errorTitle": "Status unavailable",
      },
    };

    const S = {
      anchor: {
        display: "inline-flex",
        alignItems: "center",
        minWidth: 0,
        maxWidth: "100%",
        fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
        lineHeight: "calc(20px + var(--dsh-content-font-delta-secondary, 0px))",
      },
      pill: {
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        boxSizing: "border-box",
        maxWidth: "100%",
        padding: "1px 8px",
        border: "none",
        borderRadius: "var(--dsw-radius-sm, 4px)",
        background: "transparent",
        color: C.tertiary,
        font: "inherit",
        fontVariantNumeric: "tabular-nums",
        lineHeight: "inherit",
        whiteSpace: "nowrap",
        cursor: "pointer",
        appearance: "none",
      },
      dot: {
        display: "inline-block",
        width: 6,
        height: 6,
        borderRadius: "50%",
        background: C.tertiary,
        flex: "0 0 auto",
      },
      dialog: {
        position: "fixed",
        zIndex: 1100,
        left: 12,
        bottom: 56,
        boxSizing: "border-box",
        width: "max-content",
        minWidth: "min(300px, calc(100vw - 24px))",
        maxWidth: "min(440px, calc(100vw - 24px))",
        maxHeight: "calc(100dvh - 24px)",
        padding: "14px 16px",
        border: 0,
        borderRadius: "var(--dsw-radius-lg, 12px)",
        background: C.menu,
        backdropFilter: "var(--dsw-menu-backdrop-filter, none)",
        boxShadow: C.shadow,
        color: C.secondary,
        fontSize: 12,
        lineHeight: "18px",
        overflow: "auto",
      },
      titleRow: {
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: 12,
        marginBottom: 10,
      },
      title: { color: C.primary, fontSize: 13, fontWeight: 600, lineHeight: "20px" },
      caption: { color: C.tertiary, fontSize: 11 },
      pathRow: { display: "flex", flexDirection: "column", gap: 2, marginBottom: 10 },
      pathLabel: { color: C.tertiary, fontSize: 11 },
      pathCode: {
        fontFamily: MONO,
        fontSize: 12,
        lineHeight: "18px",
        color: C.primary,
        whiteSpace: "normal",
        overflowWrap: "anywhere",
        wordBreak: "break-word",
      },
      stats: { display: "flex", flexDirection: "column", gap: 3 },
      statRow: { display: "flex", alignItems: "baseline", gap: 10, minWidth: 0 },
      statLabel: { color: C.tertiary, flex: "0 0 auto", minWidth: 56 },
      statValue: {
        color: C.secondary,
        minWidth: 0,
        overflowWrap: "anywhere",
        wordBreak: "break-word",
        fontVariantNumeric: "tabular-nums",
      },
      block: { marginTop: 8, display: "flex", flexDirection: "column", gap: 3 },
      message: { color: C.secondary, fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
      error: { color: C.danger, fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
      notice: { color: C.ok, fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
      failureTitle: { color: C.danger, fontWeight: 600 },
      muted: { color: C.tertiary, fontSize: 12 },
      actions: { display: "flex", alignItems: "center", gap: 8, marginTop: 12 },
      btn: {
        font: "inherit",
        fontSize: 12,
        lineHeight: "20px",
        padding: "3px 12px",
        borderRadius: "var(--dsw-radius-sm, 4px)",
        border: "1px solid " + C.border,
        background: "transparent",
        color: C.primary,
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontWeight: 600,
      },
      btnOff: {
        font: "inherit",
        fontSize: 12,
        lineHeight: "20px",
        padding: "3px 12px",
        borderRadius: "var(--dsw-radius-sm, 4px)",
        border: "1px solid " + C.border,
        background: "transparent",
        color: C.tertiary,
        cursor: "default",
        whiteSpace: "nowrap",
        opacity: 0.7,
      },
      dashboard: {
        display: "flex",
        flexDirection: "column",
        gap: 14,
        height: "100%",
        minHeight: 0,
        boxSizing: "border-box",
        padding: "16px 20px",
        overflow: "auto",
        color: C.secondary,
        fontSize: 13,
        lineHeight: "20px",
      },
      dashboardHeader: {
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      },
      dashboardHeading: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 },
      dashboardTitle: { color: C.primary, fontSize: 16, fontWeight: 600, lineHeight: "24px" },
      dashboardCaption: { color: C.tertiary, fontSize: 12 },
      dashboardActions: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      cards: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
        gap: 12,
        alignItems: "start",
      },
      card: {
        border: "1px solid " + C.border,
        borderRadius: "var(--dsw-radius-lg, 12px)",
        padding: "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minWidth: 0,
      },
      cardTitle: { color: C.primary, fontSize: 13, fontWeight: 600, lineHeight: "20px" },
      stateRow: { display: "flex", alignItems: "center", gap: 6, color: C.secondary, fontWeight: 600 },
      callList: { display: "flex", flexDirection: "column", gap: 6 },
      callRow: {
        display: "flex",
        flexDirection: "column",
        gap: 2,
        paddingTop: 6,
        borderTop: "1px solid " + C.border,
        minWidth: 0,
      },
      callMain: {
        color: C.primary,
        fontFamily: MONO,
        fontSize: 12,
        lineHeight: "18px",
        overflowWrap: "anywhere",
        wordBreak: "break-word",
      },
      callMeta: { color: C.tertiary, fontSize: 11, display: "flex", flexWrap: "wrap", gap: 8 },
      callError: { color: C.danger, fontSize: 11, overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
    };

    function isFiniteNumber(value) {
      return typeof value === "number" && Number.isFinite(value);
    }

    /** 缺失或非数值的字段显示占位，绝不当成 0。 */
    function numberText(value) {
      return isFiniteNumber(value) ? String(value) : "—";
    }

    function errorMessage(error) {
      if (error && typeof error.message === "string" && error.message !== "") return error.message;
      return String(error);
    }

    function hasOwn(object, key) {
      return Object.prototype.hasOwnProperty.call(object, key);
    }

    /** 替换 locale 字典里的模板参数；缺失的参数保留占位符，避免静默显示错值。 */
    function translateWith(table, key, params) {
      var fallback = hasOwn(DICTIONARIES.en, key) ? DICTIONARIES.en[key] : key;
      var value = table && hasOwn(table, key) ? table[key] : fallback;
      if (typeof value !== "string") return key;
      if (!params || typeof params !== "object") return value;
      return value.replace(/\{([A-Za-z0-9_]+)\}/g, function (match, name) {
        if (!hasOwn(params, name) || params[name] === null || params[name] === undefined) return match;
        return String(params[name]);
      });
    }

    /** locale 注册失败或插槽未提供 t 时回退英文；正常情况下组件使用插槽注入的 t。 */
    function translateEnglish(key, params) {
      return translateWith(DICTIONARIES.en, key, params);
    }

    /** 官方 locale 每次语言或字典 revision 变化都会给出新的 t；把它纳入 portal 的缓存键。 */
    var translationIds = typeof WeakMap === "function" ? new WeakMap() : null;
    var nextTranslationId = 1;
    function translationId(t) {
      if (typeof t !== "function" || !translationIds) return "fallback";
      if (!translationIds.has(t)) translationIds.set(t, String(nextTranslationId++));
      return translationIds.get(t);
    }

    /** epoch 毫秒 → 本地时间 YYYY-MM-DD HH:mm；无效值显示占位。 */
    function formatTime(value) {
      if (!isFiniteNumber(value) || value <= 0) return "—";
      var date = new Date(value);
      if (Number.isNaN(date.getTime())) return "—";
      function pad(number) {
        return number < 10 ? "0" + number : String(number);
      }
      return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
        + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
    }

    /** epoch 毫秒 → 本地 HH:mm，用于「数据截至」时间戳。 */
    function formatClock(value) {
      if (!isFiniteNumber(value) || value <= 0) return "—";
      var date = new Date(value);
      if (Number.isNaN(date.getTime())) return "—";
      function pad(number) { return number < 10 ? "0" + number : String(number); }
      return pad(date.getHours()) + ":" + pad(date.getMinutes());
    }

    /** 页面隐藏时不刷新、不保留计时器。 */
    function documentIsVisible() {
      return typeof document === "undefined" || !document || document.visibilityState !== "hidden";
    }

    /** Node 测试里的计时器不阻止进程退出；浏览器返回数字时此调用不存在。 */
    function unrefTimer(timer) {
      if (timer && typeof timer.unref === "function") timer.unref();
      return timer;
    }

    /** 弹层内可 Tab 到的元素，文档顺序；不支持 DOM 查询的宿主返回空列表。 */
    function focusableIn(container) {
      if (!container || typeof container.querySelectorAll !== "function") return [];
      try {
        var nodes = container.querySelectorAll(FOCUSABLE_SELECTOR);
        return Array.prototype.slice.call(nodes || []).filter(function (node) {
          return node && typeof node.focus === "function" && node.disabled !== true && node.tabIndex !== -1;
        });
      } catch (error) {
        return [];
      }
    }

    /** 是否是「尚未建图」的两种正常空状态；服务端明确给出的当前错误键优先于旧的 reason 猜测。 */
    function isNotBuiltState(view, failure) {
      if (failure) return false;
      if (!view) return false;
      if (view.phase === "notBuilt") return true;
      if (view.phase !== "error") return false;
      var key = view.message && typeof view.message.key === "string" ? view.message.key : "";
      if (key !== "") return key === "panel.stateMissing" || key === "panel.stateLegacy";
      return view.reason === "missing" || view.reason === "legacy";
    }

    /**
     * 胶囊与看板共用的状态派生。state：building / unavailable / loading / notBuilt / ready / failure。
     * 「未建图」只用于无近期失败且服务端确认 missing/legacy；当前宿主的 sessionUnavailable、
     * sessionTooLarge、rootSessionConflict 等带键错误一律是 failure，不被旧 reason 误判为可建图。
     * 文案按 surface 选择胶囊或看板字典，语义与颜色来自同一处。
     */
    function derivePanelState(view, options) {
      var opts = options || {};
      var t = typeof opts.t === "function" ? opts.t : translateEnglish;
      var surface = opts.surface === "dashboard" ? "dashboard" : "dock";
      var available = opts.available !== false;
      var settled = opts.settled !== false;
      var failure = available && settled ? visibleFailure(view) : null;
      if (opts.busy === true) {
        return { state: "building", tone: "muted", label: t(surface === "dashboard" ? "dashboard.stateBuilding" : "pill.building"), failure: failure };
      }
      if (!available) {
        return { state: "unavailable", tone: "muted", label: t(surface === "dashboard" ? "dashboard.noSession" : "pill.notBuilt"), failure: null };
      }
      if (!settled || !view || view.phase === "loading") {
        return { state: "loading", tone: "muted", label: t(surface === "dashboard" ? "dashboard.stateLoading" : "pill.loading"), failure: null };
      }
      if (isNotBuiltState(view, failure)) {
        return { state: "notBuilt", tone: "muted", label: t(surface === "dashboard" ? "dashboard.stateNotBuilt" : "pill.notBuilt"), failure: null };
      }
      if (view.phase === "ready" && view.status && failure === null) {
        var staleCount = view.staleFileCount;
        var stale = isFiniteNumber(staleCount) && staleCount > 0;
        var tone = stale ? "warn" : "ok";
        if (surface === "dashboard") {
          return { state: "ready", tone: tone, label: t("dashboard.stateReady"), failure: null };
        }
        var symbolText = t(view.status.nodeCount === 1 ? "pill.symbols.one" : "pill.symbols.other", { count: numberText(view.status.nodeCount) });
        var label = symbolText;
        if (stale) {
          label += t(staleCount === 1 ? "pill.stale.one" : "pill.stale.other", {
            qualifier: view.staleFileCountTruncated === true ? "≥" : "",
            stale: String(staleCount),
          });
        }
        return { state: "ready", tone: tone, label: label, failure: null };
      }
      return { state: "failure", tone: "danger", label: t(surface === "dashboard" ? "dashboard.stateError" : "pill.failed"), failure: failure };
    }

    /** 只接受 last-error.json 的已知形状；缺字段或未知来源一律当作没有记录。 */
    function parseFailure(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      var source = value.source;
      if (source !== "auto" && source !== "tool" && source !== "watch") return null;
      if (!isFiniteNumber(value.failedAt) || typeof value.message !== "string") return null;
      return { failedAt: value.failedAt, message: value.message, source: source };
    }

    /**
     * 失败记录只有在它比最近一次成功索引更新时才解释为「失败」。旧失败记录不能把已经
     * 重建成功的图谱染红；未建图（没有 indexedAt）时任何可读的失败记录都算数。
     */
    function visibleFailure(view) {
      var failure = parseFailure(view.failure);
      if (!failure) return null;
      var indexedAt = view.status && view.status.indexedAt;
      if (view.phase === "ready" && isFiniteNumber(indexedAt) && failure.failedAt < indexedAt) return null;
      return failure;
    }

    /** 把引擎遥测整理成弹层用的文本；没有遥测时返回 null，不编造数字。 */
    function engineDetails(status, t) {
      var engine = status && typeof status === "object" ? status.engine : null;
      if (!engine || typeof engine !== "object" || Array.isArray(engine)) return null;
      var requested = typeof engine.requested === "string" ? engine.requested : "—";
      var actual = typeof engine.actual === "string" ? engine.actual : "—";
      var native = numberText(engine.nativeFiles);
      var fallbackTotal = null;
      var reasons = [];
      var fallback = engine.fallback && typeof engine.fallback === "object" ? engine.fallback : null;
      if (fallback) {
        var counts = [];
        var complete = true;
        for (var index = 0; index < FALLBACK_REASONS.length; index += 1) {
          var key = FALLBACK_REASONS[index][0];
          var label = FALLBACK_REASONS[index][1];
          var count = fallback[key];
          if (isFiniteNumber(count)) {
            counts.push(count);
            if (count > 0) reasons.push(t(label) + " " + count);
          } else {
            complete = false;
          }
        }
        if (complete) {
          var total = 0;
          for (var countIndex = 0; countIndex < counts.length; countIndex += 1) total += counts[countIndex];
          fallbackTotal = String(total);
        }
      }
      return {
        requested: requested,
        actual: actual,
        native: native,
        fallback: fallbackTotal === null ? "—" : fallbackTotal,
        reasons: reasons.join(" · "),
      };
    }

    /** 语言分布来自状态里的 languages（若宿主版本没有就不显示）。 */
    function languageDetails(status) {
      var list = status && Array.isArray(status.languages) ? status.languages : [];
      var parts = [];
      for (var index = 0; index < list.length; index += 1) {
        var item = list[index];
        if (item && typeof item === "object" && typeof item.language === "string") {
          parts.push(item.language + " " + numberText(item.fileCount));
        }
      }
      return parts.length > 0 ? parts.join(" ") : null;
    }

    /** 旧宿主没有 reason 字段时，从它既有的提示文案判断「未建图」的两种情形。 */
    function classifyReason(reason, message) {
      if (reason === "missing" || reason === "legacy" || reason === "unreadable") return reason;
      if (typeof message === "string" && message !== "") {
        if (message.indexOf("旧版本") >= 0) return "legacy";
        if (message.indexOf("还没有索引") >= 0 || message.indexOf("没有索引") >= 0) return "missing";
      }
      return null;
    }

    /** 当前服务端会发送的消息键白名单；旧响应没有键时走下面的兼容路径。 */
    const SERVER_MESSAGE_KEYS = [
      "panel.unknownEndpoint", "panel.requestFailed", "panel.invalidRoot", "panel.sessionUnavailable",
      "panel.sessionTooLarge", "panel.rootSessionConflict",
      "panel.stateUnreadable", "panel.stateLegacy", "panel.stateMissing",
      "panel.reindexBusy", "panel.reindexSuccess", "panel.reindexFailed",
      "panel.bodyTooLarge", "panel.bodyInvalidJson",
    ];
    const STATE_MESSAGE_KEYS = {
      missing: "panel.stateMissing", legacy: "panel.stateLegacy", unreadable: "panel.stateUnreadable",
    };
    /** 0.6.5 及更早的服务端只返回固定中文文案；精确匹配后仍可被新 UI 本地化。 */
    const LEGACY_ERROR_KEYS = {
      "这个工作区还没有索引，先跑一次 codegraph_index": "panel.stateMissing",
      "这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建": "panel.stateLegacy",
      "索引状态文件无法解析，先跑一次 codegraph_index 重建": "panel.stateUnreadable",
      "这个工作区正在重建": "panel.reindexBusy",
      "请求体过大": "panel.bodyTooLarge",
      "请求体不是合法 JSON": "panel.bodyInvalidJson",
      "未知的面板接口": "panel.unknownEndpoint",
      "root 必须是一个存在的绝对路径": "panel.invalidRoot",
      "会话不存在或当前进程无法访问该会话": "panel.sessionUnavailable",
    };

    function isServerMessageKey(value) {
      return typeof value === "string" && SERVER_MESSAGE_KEYS.indexOf(value) >= 0;
    }

    function copyMessageParams(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      var params = {};
      var found = false;
      var keys = Object.keys(value);
      for (var index = 0; index < keys.length; index += 1) {
        var item = value[keys[index]];
        if (typeof item === "string" || isFiniteNumber(item)) {
          params[keys[index]] = item;
          found = true;
        }
      }
      return found ? params : null;
    }

    /** 本地化消息描述符：保留键/参数，切换语言时重新渲染，而不是保存已翻译的字符串。 */
    function makeMessage(key, params, diagnostic) {
      return {
        key: key,
        params: params || null,
        diagnostic: typeof diagnostic === "string" && diagnostic !== "" ? diagnostic : null,
        text: null,
      };
    }

    function rawDescriptor(text) {
      return { key: null, params: null, diagnostic: null, text: text };
    }

    function legacyErrorKey(message) {
      return typeof message === "string" && hasOwn(LEGACY_ERROR_KEYS, message) ? LEGACY_ERROR_KEYS[message] : null;
    }

    /** 新响应优先用 messageKey；旧响应按 reason 或固定文案识别，未知文本原样保留。 */
    function stateErrorDescriptor(body, reason) {
      if (body && isServerMessageKey(body.messageKey)) {
        return makeMessage(body.messageKey, copyMessageParams(body.messageParams), body.diagnostic);
      }
      var message = body && typeof body.message === "string" && body.message !== "" ? body.message : null;
      var stateKey = reason && hasOwn(STATE_MESSAGE_KEYS, reason) ? STATE_MESSAGE_KEYS[reason] : null;
      if (stateKey) return makeMessage(stateKey, body && copyMessageParams(body.messageParams), null);
      var legacyKey = legacyErrorKey(message);
      if (legacyKey) return makeMessage(legacyKey, null, null);
      return message ? rawDescriptor(message) : null;
    }

    function rebuildErrorDescriptor(body) {
      if (body && isServerMessageKey(body.messageKey)) {
        return makeMessage(body.messageKey, copyMessageParams(body.messageParams), body.diagnostic);
      }
      var message = body && typeof body.message === "string" && body.message !== "" ? body.message : null;
      var legacyKey = legacyErrorKey(message);
      if (legacyKey) return makeMessage(legacyKey, null, null);
      return message ? rawDescriptor(message) : null;
    }

    /** 成功的重建响应：新宿主给键和参数；旧宿主给固定中文，解析数字后仍可本地化。 */
    function rebuildSuccessDescriptor(body) {
      if (body && isServerMessageKey(body.messageKey)) {
        return makeMessage(body.messageKey, copyMessageParams(body.messageParams), body.diagnostic);
      }
      var message = body && typeof body.message === "string" ? body.message : null;
      var legacyMatch = message ? /^已重建：(\d+) 文件 \/ (\d+) 符号$/.exec(message) : null;
      if (legacyMatch) {
        return makeMessage("panel.reindexSuccess", { files: Number(legacyMatch[1]), nodes: Number(legacyMatch[2]) }, null);
      }
      return message ? rawDescriptor(message) : null;
    }

    /**
     * 读一次 /state，把 HTTP/解析/网络错误都收敛成一个结构。成功响应里 freshness 缺席
     * （旧宿主）时给 null，而不是 0——「不知道」与「没有待更新文件」必须能区分。
     */
    /**
     * Read one state response from the host. A session id request is preferred; only an older host
     * that rejects it without a recognized messageKey falls back to the legacy explicit-root
     * request. A current host answer (session unavailable, invalid root, too-large, conflict) is
     * final, and an empty root never sends a `?root=` request of its own.
     */
    async function fetchState(root, sessionId) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var first = id !== ""
        ? await requestState(API + "/state?sessionId=" + encodeURIComponent(id))
        : null;
      var hasRoot = typeof root === "string" && root.trim() !== "";
      var useFirst = first !== null && (first.retryWithRoot !== true || !hasRoot);
      var answer = useFirst ? first : await requestState(API + "/state?root=" + encodeURIComponent(root));
      if (answer.networkError) {
        return { ok: false, message: makeMessage("error.requestFailed", { detail: errorMessage(answer.networkError) }, null), reason: null, failure: null, scope: null, indexed: false, root: null, activity: null, watch: null };
      }
      var response = answer.response;
      var body = answer.body;
      var parseFailed = answer.parseFailed;
      var bodyObject = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      if (parseFailed) {
        if (response.ok === true) {
          return { ok: false, message: makeMessage("error.noStatusResponse", null, null), reason: null, failure: null, scope: null, indexed: false, root: null, activity: null, watch: null };
        }
        return { ok: false, message: makeMessage("error.httpStatus", { status: String(response.status) }, null), reason: null, failure: null, scope: null, indexed: false, root: null, activity: null, watch: null };
      }
      if (response.ok === true) {
        if (bodyObject && bodyObject.ok === true
          && bodyObject.scope && typeof bodyObject.scope === "object" && !Array.isArray(bodyObject.scope)
          && bodyObject.scope.kind === "graph" && bodyObject.indexed === false) {
          return {
            ok: true,
            indexed: false,
            status: null,
            scope: bodyObject.scope,
            root: typeof bodyObject.root === "string" ? bodyObject.root : root,
            staleFileCount: null,
            staleFileCountTruncated: false,
            failure: parseFailure(bodyObject.failure),
            activity: parseActivity(bodyObject.activity),
            watch: parseWatch(bodyObject.watch),
          };
        }
        if (bodyObject && bodyObject.ok === true
          && bodyObject.status && typeof bodyObject.status === "object" && !Array.isArray(bodyObject.status)) {
          return {
            ok: true,
            indexed: true,
            status: bodyObject.status,
            scope: bodyObject.scope && typeof bodyObject.scope === "object" && bodyObject.scope.kind === "graph" ? bodyObject.scope : null,
            root: typeof bodyObject.root === "string" ? bodyObject.root : root,
            staleFileCount: isFiniteNumber(bodyObject.staleFileCount) ? bodyObject.staleFileCount : null,
            staleFileCountTruncated: bodyObject.staleFileCountTruncated === true,
            failure: parseFailure(bodyObject.failure),
            activity: parseActivity(bodyObject.activity),
            watch: parseWatch(bodyObject.watch),
          };
        }
        if (bodyObject && bodyObject.ok === false) {
          var legacyMessage = typeof bodyObject.message === "string" ? bodyObject.message : "";
          var stateReason = classifyReason(bodyObject.reason, legacyMessage);
          return {
            ok: false,
            message: stateErrorDescriptor(bodyObject, stateReason) || makeMessage("error.noStatusResponse", null, null),
            reason: stateReason,
            failure: parseFailure(bodyObject.failure),
            scope: null,
            indexed: false,
            root: typeof bodyObject.root === "string" ? bodyObject.root : null,
            activity: parseActivity(bodyObject.activity),
            watch: parseWatch(bodyObject.watch),
          };
        }
        return { ok: false, message: makeMessage("error.noStatusResponse", null, null), reason: null, failure: null, scope: null, indexed: false, root: null, activity: null, watch: null };
      }
      var rawMessage = bodyObject && typeof bodyObject.message === "string" && bodyObject.message !== ""
        ? bodyObject.message
        : "";
      var responseReason = classifyReason(bodyObject && bodyObject.reason, rawMessage);
      return {
        ok: false,
        message: stateErrorDescriptor(bodyObject, responseReason)
          || (rawMessage ? rawDescriptor(rawMessage) : makeMessage("error.httpStatus", { status: String(response.status) }, null)),
        reason: responseReason,
        failure: parseFailure(bodyObject && bodyObject.failure),
        scope: null,
        indexed: false,
        root: typeof bodyObject === "object" && bodyObject !== null && typeof bodyObject.root === "string" ? bodyObject.root : null,
        activity: null,
        watch: null,
      };
    }

    /** Perform one state request; network failures become a structured error instead of throwing. */
    async function requestState(url) {
      var response;
      try {
        response = await fetch(url);
      } catch (error) {
        return {
          response: { ok: false, status: 0 },
          body: null,
          parseFailed: true,
          retryWithRoot: false,
          networkError: error,
        };
      }
      var body = null;
      var parseFailed = false;
      try {
        body = await response.json();
      } catch (error) {
        parseFailed = true;
      }
      var bodyObject = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      // Only a 404 without a messageKey this client knows can be an older host that has no session
      // route. Every current server key, including the session errors, is terminal.
      var legacyHostRejected = response.ok !== true && response.status === 404
        && (bodyObject === null || !isServerMessageKey(bodyObject.messageKey));
      return { response: response, body: body, parseFailed: parseFailed, retryWithRoot: legacyHostRejected };
    }

    /**
     * 校验并裁剪服务端返回的会话调用统计；旧宿主没有该字段时返回 null。
     * totalCalls 是可用性的必要条件；各分类计数缺失或非有限数时保留 null（界面显示「—」），
     * 绝不把未知补成 0。旧宿主仅提供 totalCalls 或部分计数时仍可读取已有事实。
     */
    function parseActivity(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      if (!isFiniteNumber(value.totalCalls)) return null;
      var calls = [];
      if (Array.isArray(value.calls)) {
        for (var index = 0; index < value.calls.length && calls.length < 30; index += 1) {
          var call = value.calls[index];
          if (!call || typeof call !== "object" || Array.isArray(call)) continue;
          if (call.tool !== "codegraph" && call.tool !== "codegraph_index") continue;
          if (!isFiniteNumber(call.startedAt)) continue;
          calls.push({
            id: isFiniteNumber(call.id) ? call.id : index,
            tool: call.tool,
            operation: typeof call.operation === "string" ? call.operation : "",
            subject: typeof call.subject === "string" ? call.subject : null,
            startedAt: call.startedAt,
            durationMs: isFiniteNumber(call.durationMs) ? call.durationMs : null,
            ok: call.ok === true ? true : call.ok === false ? false : null,
            background: call.background === true,
            status: typeof call.status === "string" ? call.status : null,
            error: typeof call.error === "string" ? call.error : null,
          });
        }
      }
      return {
        totalCalls: value.totalCalls,
        queryCalls: isFiniteNumber(value.queryCalls) ? value.queryCalls : null,
        indexCalls: isFiniteNumber(value.indexCalls) ? value.indexCalls : null,
        failedCalls: isFiniteNumber(value.failedCalls) ? value.failedCalls : null,
        inFlightCalls: isFiniteNumber(value.inFlightCalls) ? value.inFlightCalls : null,
        lastCallAt: isFiniteNumber(value.lastCallAt) ? value.lastCallAt : null,
        lastTool: value.lastTool === "codegraph" || value.lastTool === "codegraph_index" ? value.lastTool : null,
        lastOperation: typeof value.lastOperation === "string" ? value.lastOperation : null,
        calls: calls,
      };
    }

    /** 校验文件监听状态；没有记录时返回 null，由界面显示「未监听」。 */
    function parseWatch(value) {
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.watching !== "boolean") return null;
      return {
        watching: value.watching,
        code: typeof value.code === "string" ? value.code : null,
        at: isFiniteNumber(value.at) ? value.at : null,
      };
    }

    function metaRow(key, label, value) {
      return h(
        "div",
        { key: key, style: S.statRow },
        h("span", { style: S.statLabel }, label),
        h("span", { style: S.statValue }, value),
      );
    }

    /** 会话底部统计行的图谱状态胶囊与弹层。 */
    function CodegraphDockEntry(props) {
      var sessionId = props && props.sessionId;
      var useSessions = props && props.useSessions;
      var t = props && typeof props.t === "function" ? props.t : translateEnglish;
      var cwd = useSessions((state) => {
        var session = state && state.byId ? state.byId[sessionId] : undefined;
        return session ? session.cwd : undefined;
      });
      var root = typeof cwd === "string" ? cwd.trim() : "";
      var sessionKey = typeof sessionId === "string" ? sessionId : "";

      var [view, setView] = useState(() => ({
        root: null,
        sessionId: null,
        phase: "loading",
        indexed: false,
        scope: null,
        status: null,
        staleFileCount: null,
        staleFileCountTruncated: false,
        failure: null,
        reason: null,
        message: null,
      }));
      var [busy, setBusy] = useState(false);
      var [open, setOpen] = useState(false);
      var [notice, setNotice] = useState(null);
      var [actionError, setActionError] = useState(null);
      var [asOf, setAsOf] = useState(null);
      var [elapsedSeconds, setElapsedSeconds] = useState(0);
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var inFlightRef = useRef(false);
      var lastLoadRef = useRef(0);
      var loadStateRef = useRef(null);
      var anchorRef = useRef(null);
      var triggerRef = useRef(null);
      var dialogRef = useRef(null);
      var portalRef = useRef(null);

      async function loadState(targetRoot, quiet, targetSessionId) {
        var seq = ++seqRef.current;
        inFlightRef.current = true;
        if (!quiet) {
          setAsOf(null);
          setView({
            root: targetRoot,
            sessionId: targetSessionId,
            phase: "loading",
            indexed: false,
            scope: null,
            status: null,
            staleFileCount: null,
            staleFileCountTruncated: false,
            failure: null,
            reason: null,
            message: null,
          });
        }
        try {
          var result = await fetchState(targetRoot, targetSessionId);
          if (seqRef.current !== seq) return;
          // lastLoadRef keeps the 5s focus/visibility throttle meaningful after any completed read.
          lastLoadRef.current = Date.now();
          if (result.ok) {
            // Only a successful read advances the visible data timestamp; failures keep it unchanged.
            setAsOf(lastLoadRef.current);
            setView({
              root: targetRoot,
              sessionId: targetSessionId,
              phase: result.indexed === false ? "notBuilt" : "ready",
              indexed: result.indexed !== false,
              scope: result.scope || null,
              status: result.status,
              staleFileCount: result.staleFileCount,
              staleFileCountTruncated: result.staleFileCountTruncated,
              failure: result.failure,
              reason: null,
              message: null,
            });
          } else {
            setView({
              root: targetRoot,
              sessionId: targetSessionId,
              phase: "error",
              indexed: false,
              scope: null,
              status: null,
              staleFileCount: null,
              staleFileCountTruncated: false,
              failure: result.failure,
              reason: result.reason,
              message: result.message,
            });
          }
        } finally {
          if (seqRef.current === seq) inFlightRef.current = false;
        }
      }
      loadStateRef.current = loadState;

      useEffect(() => {
        lastLoadRef.current = 0;
        if (root === "") {
          seqRef.current += 1;
          return;
        }
        loadState(root, false, sessionKey);
      }, [root, sessionKey]);

      // 只在页面可见时轮询；focus/visibilitychange 触发刷新但至少间隔 5 秒，隐藏时暂停并清掉计时器。
      useEffect(function () {
        if (root === "") return;
        var stopped = false;
        var timer = null;
        function clearTimer() {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        }
        function schedule(delay) {
          clearTimer();
          if (stopped || !documentIsVisible()) return;
          timer = unrefTimer(setTimeout(tick, delay));
        }
        function tick() {
          // Direct focus/visibility ticks may run while the poll timer is still pending.
          clearTimer();
          if (stopped || !documentIsVisible()) return;
          if (busyRef.current || inFlightRef.current) {
            schedule(AUTO_REFRESH_POLL_MS);
            return;
          }
          var since = lastLoadRef.current > 0 ? Date.now() - lastLoadRef.current : Infinity;
          if (since < AUTO_REFRESH_MIN_GAP_MS) {
            schedule(AUTO_REFRESH_MIN_GAP_MS - since);
            return;
          }
          schedule(AUTO_REFRESH_POLL_MS);
          loadStateRef.current(root, true, sessionKey);
        }
        function onVisibilityChange() {
          if (documentIsVisible()) tick();
          else clearTimer();
        }
        function onFocus() {
          if (documentIsVisible()) tick();
        }
        document.addEventListener("visibilitychange", onVisibilityChange);
        if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
          window.addEventListener("focus", onFocus);
        }
        schedule(AUTO_REFRESH_POLL_MS);
        return function () {
          stopped = true;
          clearTimer();
          document.removeEventListener("visibilitychange", onVisibilityChange);
          if (typeof window !== "undefined" && window && typeof window.removeEventListener === "function") {
            window.removeEventListener("focus", onFocus);
          }
        };
      }, [root, sessionKey]);

      // 同步重建期间只展示本页真实已等待的秒数；没有宿主进度事件，也不伪造百分比或阶段。
      useEffect(function () {
        if (!busy) {
          setElapsedSeconds(0);
          return;
        }
        var started = Date.now();
        setElapsedSeconds(0);
        var timer = unrefTimer(setInterval(function () {
          setElapsedSeconds(Math.max(0, Math.floor((Date.now() - started) / 1000)));
        }, 1000));
        return function () {
          clearInterval(timer);
        };
      }, [busy]);

      useEffect(() => {
        if (!open) return;
        var trigger = triggerRef.current;
        var dialog = dialogRef.current;
        if (dialog) {
          var items = focusableIn(dialog);
          var target = items.length > 0 ? items[0] : dialog;
          if (typeof target.focus === "function") {
            try { target.focus({ preventScroll: true }); } catch (error) { target.focus(); }
          }
        }
        return () => {
          if (trigger && typeof trigger.focus === "function") {
            try { trigger.focus({ preventScroll: true }); } catch (error) { trigger.focus(); }
          }
        };
      }, [open]);

      useEffect(() => {
        if (!open) return;
        function onKeyDown(event) {
          if (event && event.key === "Tab") {
            var dialog = dialogRef.current;
            if (!dialog) return;
            var items = focusableIn(dialog);
            if (items.length === 0) {
              event.preventDefault();
              if (typeof dialog.focus === "function") dialog.focus();
              return;
            }
            var active = typeof document !== "undefined" ? document.activeElement : null;
            var index = items.indexOf(active);
            if (event.shiftKey) {
              if (index <= 0) {
                event.preventDefault();
                items[items.length - 1].focus();
              }
            } else if (index === -1 || index === items.length - 1) {
              event.preventDefault();
              items[0].focus();
            }
          }
          if (event && event.key === "Escape") setOpen(false);
        }
        function onPointerDown(event) {
          var target = event ? event.target : null;
          var anchor = anchorRef.current;
          var dialog = dialogRef.current;
          if (anchor && typeof anchor.contains === "function" && anchor.contains(target)) return;
          if (dialog && typeof dialog.contains === "function" && dialog.contains(target)) return;
          setOpen(false);
        }
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown);
        return () => {
          document.removeEventListener("keydown", onKeyDown);
          document.removeEventListener("pointerdown", onPointerDown);
        };
      }, [open]);

      function toggleOpen() {
        if (!open && root !== "") loadState(root, true, sessionKey);
        setOpen(!open);
      }

      async function handleReindex() {
        if (root === "" || busyRef.current) return;
        var target = root;
        var targetSessionId = sessionKey;
        busyRef.current = true;
        setBusy(true);
        setNotice(null);
        setActionError(null);
        var nextNotice = null;
        var nextError = null;
        try {
          var response;
          try {
            response = await fetch(API + "/reindex", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(targetSessionId !== "" ? { sessionId: targetSessionId } : { root: target }),
            });
          } catch (error) {
            nextError = makeMessage("error.requestFailed", { detail: errorMessage(error) }, null);
          }
          if (response) {
            var body = null;
            try {
              body = await response.json();
            } catch (error) {
              body = null;
            }
            if (response.ok === true && body && body.ok === true) {
              nextNotice = rebuildSuccessDescriptor(body) || makeMessage("notice.updated", null, null);
            } else {
              nextError = rebuildErrorDescriptor(body)
                || (response.ok === true
                  ? makeMessage("error.noRebuildResult", null, null)
                  : makeMessage("error.httpStatus", { status: String(response.status) }, null));
            }
          }
        } catch (error) {
          if (nextError === null) nextError = makeMessage("error.requestFailed", { detail: errorMessage(error) }, null);
        }
        if (nextNotice !== null) setNotice(nextNotice);
        if (nextError !== null) setActionError(nextError);
        try {
          await loadState(target, true, targetSessionId);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }

      var settled = root !== "" && view.root === root && view.sessionId === sessionKey;
      var phase = root === "" ? "workspace" : settled ? view.phase : "loading";
      var status = settled ? view.status : null;
      var staleFileCount = settled ? view.staleFileCount : null;
      var staleFileCountTruncated = settled ? view.staleFileCountTruncated === true : false;
      var derived = derivePanelState(view, { surface: "dock", available: root !== "", settled: settled, busy: busy, t: t });
      var failure = derived.failure;
      var tone = derived.tone;
      var label = derived.label;

      // 建图入口由目标本身是否有索引决定；失败记录仍应允许初次建立，而不是误称「重建索引」。
      var action = null;
      if (root !== "" && phase !== "loading") {
        var hasNoIndex = phase === "notBuilt" || (phase === "error" && (view.reason === "missing" || view.reason === "legacy"));
        if (status) {
          action = "refresh";
        } else if (hasNoIndex) {
          action = "build";
        } else if (phase === "error" || phase === "ready") {
          action = "refresh";
        }
      }

      function dialogStyle() {
        var base = {
          position: S.dialog.position,
          zIndex: S.dialog.zIndex,
          bottom: S.dialog.bottom,
          left: S.dialog.left,
          boxSizing: S.dialog.boxSizing,
          width: S.dialog.width,
          minWidth: S.dialog.minWidth,
          maxWidth: S.dialog.maxWidth,
          maxHeight: S.dialog.maxHeight,
          padding: S.dialog.padding,
          border: 0,
          borderRadius: S.dialog.borderRadius,
          background: S.dialog.background,
          backdropFilter: S.dialog.backdropFilter,
          boxShadow: S.dialog.boxShadow,
          color: S.dialog.color,
          fontSize: S.dialog.fontSize,
          lineHeight: S.dialog.lineHeight,
          overflow: S.dialog.overflow,
        };
        var anchor = anchorRef.current;
        if (!anchor || typeof anchor.getBoundingClientRect !== "function" || typeof window === "undefined") {
          return base;
        }
        try {
          var rect = anchor.getBoundingClientRect();
          if (!isFiniteNumber(rect.left) || !isFiniteNumber(rect.top)) return base;
          var viewportWidth = window.innerWidth || 1024;
          var viewportHeight = window.innerHeight || 768;
          var margin = 12;
          var dialogWidth = Math.min(440, Math.max(0, viewportWidth - margin * 2));
          var left = Math.max(margin, Math.min(rect.left, viewportWidth - dialogWidth - margin));
          var bottom = Math.max(margin, viewportHeight - rect.top + 8);
          var maxHeight = Math.max(0, viewportHeight - bottom - margin);
          return Object.assign({}, base, { left: left, bottom: bottom, maxHeight: maxHeight });
        } catch (error) {
          return base;
        }
      }

      var stats = [];
      if (status) {
        stats.push(metaRow("indexed-at", t("stats.indexedAt"), formatTime(status.indexedAt)));
        stats.push(metaRow("files", t("stats.files"), numberText(status.filesIndexed)));
        stats.push(metaRow("nodes", t("stats.symbols"), numberText(status.nodeCount)));
        stats.push(metaRow("edges", t("stats.edges"), numberText(status.edgeCount)));
        stats.push(metaRow("unresolved", t("stats.unresolved"), numberText(status.unresolvedCount)));
        stats.push(metaRow("internal-gaps", t("stats.internalGaps"), numberText(status.unresolvedLikelyInternalCount)));
        stats.push(metaRow("minified", t("stats.minified"), numberText(status.filesMinified)));
        var staleValue = isFiniteNumber(staleFileCount)
          ? (staleFileCountTruncated ? "≥" : "") + String(staleFileCount)
          : "—";
        stats.push(metaRow("stale", t("stats.stale"), staleValue));
        var engine = engineDetails(status, t);
        if (engine) {
          stats.push(metaRow("engine", t("stats.engine"), engine.requested + " → " + engine.actual));
          stats.push(metaRow("native", t("stats.rustExtraction"), engine.native));
          stats.push(metaRow("fallback", t("stats.jsFallback"), engine.fallback));
          if (engine.reasons !== "") stats.push(metaRow("reasons", t("stats.fallbackReasons"), engine.reasons));
        }
        var languages = languageDetails(status);
        if (languages !== null) stats.push(metaRow("languages", t("stats.languages"), languages));
      }

      /** 主句和诊断分开渲染；诊断是宿主原始错误，不当作可翻译文案。 */
      function messageBlock(key, descriptor, style) {
        if (!descriptor) return null;
        var mainText = descriptor.key ? t(descriptor.key, descriptor.params) : descriptor.text;
        var diagnosticText = descriptor.diagnostic
          ? t("error.diagnostic", { detail: descriptor.diagnostic })
          : null;
        var live = style === S.notice
          ? { role: "status", "aria-live": "polite", "aria-atomic": "true" }
          : style === S.error || style === S.message
            ? { role: "alert", "aria-atomic": "true" }
            : {};
        return h("div", Object.assign({ key: key, style: S.block }, live),
          h("div", { style: style }, mainText),
          diagnosticText === null ? null : h("div", { style: S.muted }, diagnosticText));
      }

      var failureBlock = failure
        ? h(
            "div",
            { role: "alert", "aria-atomic": "true", style: S.block },
            h("div", { style: S.failureTitle }, t("dialog.failureTitle")),
            h("div", { style: S.error }, t("error.diagnostic", { detail: failure.message })),
            h("div", { style: S.muted }, t(FAILURE_SOURCE[failure.source] || failure.source) + " · " + formatTime(failure.failedAt)),
          )
        : null;

      var actionButton = action === null
        ? null
        : h(
            "button",
            {
              type: "button",
              style: busy ? S.btnOff : S.btn,
              disabled: busy,
              "aria-busy": busy === true,
              onClick: handleReindex,
            },
            busy ? t("action.building") : action === "build" ? t("action.build") : t("action.refresh"),
          );

      var workspaceScope = settled && view.scope && view.scope.kind === "graph" ? view.scope : null;
      var workspaceBlock = null;
      if (workspaceScope) {
        var rootLines = workspaceScope.roots.map(function (entry, index) {
          var coverage = typeof entry.coverage === "string" ? entry.coverage : "unindexed";
          var files = coverage === "indexed" && isFiniteNumber(entry.filesIndexed) ? " · " + entry.filesIndexed : "";
          var unavailable = typeof entry.unavailableReason === "string" && entry.unavailableReason !== "" ? " (" + entry.unavailableReason + ")" : "";
          return h("div", { key: entry.rootId || String(index), style: S.pathCode },
            "[" + entry.label + "] " + entry.path + " · " + t("coverage." + coverage) + files + unavailable);
        });
        workspaceBlock = h("div", { style: S.pathRow },
          h("span", { style: S.pathLabel }, t("dialog.workspaceGraph", { count: String(workspaceScope.roots.length) })),
          rootLines,
          workspaceScope.partial === true ? h("div", { style: S.muted }, t("dialog.partial")) : null);
      }

      var dialogNode = h(
        "div",
        {
          key: "codegraph-dialog",
          ref: dialogRef,
          role: "dialog",
          "aria-modal": "true",
          tabIndex: -1,
          id: "codegraph-status-dialog",
          "aria-label": t("dialog.title"),
          style: dialogStyle(),
        },
        h(
          "div",
          { style: S.titleRow },
          h("strong", { style: S.title }, t("dialog.title")),
          h("span", { style: S.caption }, t("dialog.caption")),
        ),
        workspaceBlock || h(
          "div",
          { style: S.pathRow },
          h("span", { style: S.pathLabel }, t("dialog.workspace")),
          h("code", { style: S.pathCode }, root === "" ? t("dialog.noWorkspace") : root),
        ),
        phase === "error" && view.message
          ? messageBlock("state-message", view.message, S.message)
          : null,
        phase === "loading"
          ? h("div", { style: S.block }, h("div", { style: S.muted }, t("dialog.loading")))
          : null,
        notice
          ? messageBlock("notice", notice, S.notice)
          : null,
        actionError
          ? messageBlock("action-error", actionError, S.error)
          : null,
        busy
          ? h("div", { style: S.block },
              h("div", { style: S.muted }, t("dialog.building") + (elapsedSeconds > 0 ? " · " + t("dialog.elapsed", { seconds: String(elapsedSeconds) }) : "")),
              h("div", { style: S.muted }, t("dialog.rebuildElapsedNote")))
          : null,
        stats.length > 0 ? h("div", { style: S.stats }, stats) : null,
        asOf !== null ? h("div", { style: S.muted }, t("status.asOf", { time: formatClock(asOf) })) : null,
        failureBlock,
        actionButton === null ? null : h("div", { style: S.actions }, actionButton),
      );

      var anchor = h(
        "span",
        {
          key: "codegraph-anchor",
          ref: anchorRef,
          "data-composer-stat": "codegraph",
          "data-codegraph-state": tone,
          style: S.anchor,
        },
        h(
          "button",
          {
            ref: triggerRef,
            type: "button",
            "aria-haspopup": "dialog",
            "aria-expanded": open,
            "aria-controls": "codegraph-status-dialog",
            title: t("aria.viewStatus"),
            style: S.pill,
            onClick: toggleOpen,
          },
          h("span", { style: Object.assign({}, S.dot, { background: STATE_COLOR[tone] }) }),
          label,
        ),
      );

      if (!open) return anchor;

      // 只在影响弹层内容的显示状态变化时重建 portal；同内容的重渲染复用同一个元素对象。
      var portalKey = JSON.stringify([
        root,
        sessionKey,
        phase,
        view.scope,
        status,
        staleFileCount,
        staleFileCountTruncated,
        failure,
        view.reason,
        view.message,
        busy,
        elapsedSeconds,
        asOf,
        notice,
        actionError,
        action,
        translationId(t),
        t("dialog.title"),
      ]);
      var cachedPortal = portalRef.current;
      var portalNode = cachedPortal && cachedPortal.key === portalKey
        ? cachedPortal.portal
        : ReactDOM.createPortal(dialogNode, document.body);
      if (!cachedPortal || cachedPortal.key !== portalKey) portalRef.current = { key: portalKey, portal: portalNode };

      return [anchor, portalNode];
    }

    /** 会话级「图谱上下文」看板：图谱指标、真实工具调用记录与刷新/重建。 */
    function CodegraphDashboard(props) {
      var sessionId = props && props.sessionId;
      var t = props && typeof props.t === "function" ? props.t : translateEnglish;
      var sessionKey = typeof sessionId === "string" ? sessionId : "";

      function makeView(phase, message) {
        return {
          root: null,
          sessionId: sessionKey,
          phase: phase,
          indexed: false,
          scope: null,
          status: null,
          staleFileCount: null,
          staleFileCountTruncated: false,
          failure: null,
          activity: null,
          watch: null,
          reason: null,
          message: message || null,
        };
      }

      var [view, setView] = useState(function () { return makeView("loading", null); });
      var [busy, setBusy] = useState(false);
      var [notice, setNotice] = useState(null);
      var [actionError, setActionError] = useState(null);
      var [asOf, setAsOf] = useState(null);
      var [elapsedSeconds, setElapsedSeconds] = useState(0);
      var [refreshing, setRefreshing] = useState(false);
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var inFlightRef = useRef(false);
      var refreshingRef = useRef(false);
      var lastLoadRef = useRef(0);
      var loadStateRef = useRef(null);

      async function loadState(quiet) {
        if (sessionKey === "") {
          seqRef.current += 1;
          setAsOf(null);
          setView(makeView("error", makeMessage("dashboard.noSession", null, null)));
          return false;
        }
        var seq = ++seqRef.current;
        inFlightRef.current = true;
        if (!quiet) {
          setAsOf(null);
          setView(makeView("loading", null));
        }
        try {
          var result = await fetchState("", sessionKey);
          if (seq !== seqRef.current) return false;
          // lastLoadRef keeps the 5s focus/visibility throttle meaningful after any completed read.
          lastLoadRef.current = Date.now();
          if (result.ok) {
            // Only a successful read advances the visible data timestamp; failures keep it unchanged.
            setAsOf(lastLoadRef.current);
            setView({
              root: result.root || null,
              sessionId: sessionKey,
              phase: result.indexed === false ? "notBuilt" : "ready",
              indexed: result.indexed !== false,
              scope: result.scope || null,
              status: result.status || null,
              staleFileCount: result.staleFileCount,
              staleFileCountTruncated: result.staleFileCountTruncated === true,
              failure: result.failure || null,
              activity: result.activity || null,
              watch: result.watch || null,
              reason: null,
              message: null,
            });
            return true;
          }
          setView({
            root: result.root || null,
            sessionId: sessionKey,
            phase: "error",
            indexed: false,
            scope: null,
            status: null,
            staleFileCount: null,
            staleFileCountTruncated: false,
            failure: result.failure || null,
            activity: result.activity || null,
            watch: result.watch || null,
            reason: result.reason || null,
            message: result.message || null,
          });
          return false;
        } finally {
          if (seqRef.current === seq) inFlightRef.current = false;
        }
      }
      loadStateRef.current = loadState;

      useEffect(function () {
        lastLoadRef.current = 0;
        setNotice(null);
        setActionError(null);
        if (sessionKey === "") {
          seqRef.current += 1;
          setAsOf(null);
          setView(makeView("error", makeMessage("dashboard.noSession", null, null)));
          return;
        }
        loadState(false);
      }, [sessionKey]);

      // 与胶囊相同：仅可见时低频轮询，focus 触发受最小间隔约束，隐藏即暂停；卸载移除监听和计时器。
      useEffect(function () {
        if (sessionKey === "") return;
        var stopped = false;
        var timer = null;
        function clearTimer() {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        }
        function schedule(delay) {
          clearTimer();
          if (stopped || !documentIsVisible()) return;
          timer = unrefTimer(setTimeout(tick, delay));
        }
        function tick() {
          // Direct focus/visibility ticks may run while the poll timer is still pending.
          clearTimer();
          if (stopped || !documentIsVisible()) return;
          if (busyRef.current || inFlightRef.current || refreshingRef.current) {
            schedule(AUTO_REFRESH_POLL_MS);
            return;
          }
          var since = lastLoadRef.current > 0 ? Date.now() - lastLoadRef.current : Infinity;
          if (since < AUTO_REFRESH_MIN_GAP_MS) {
            schedule(AUTO_REFRESH_MIN_GAP_MS - since);
            return;
          }
          schedule(AUTO_REFRESH_POLL_MS);
          loadStateRef.current(true);
        }
        function onVisibilityChange() {
          if (documentIsVisible()) tick();
          else clearTimer();
        }
        function onFocus() {
          if (documentIsVisible()) tick();
        }
        document.addEventListener("visibilitychange", onVisibilityChange);
        if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
          window.addEventListener("focus", onFocus);
        }
        schedule(AUTO_REFRESH_POLL_MS);
        return function () {
          stopped = true;
          clearTimer();
          document.removeEventListener("visibilitychange", onVisibilityChange);
          if (typeof window !== "undefined" && window && typeof window.removeEventListener === "function") {
            window.removeEventListener("focus", onFocus);
          }
        };
      }, [sessionKey]);

      useEffect(function () {
        if (!busy) {
          setElapsedSeconds(0);
          return;
        }
        var started = Date.now();
        setElapsedSeconds(0);
        var timer = unrefTimer(setInterval(function () {
          setElapsedSeconds(Math.max(0, Math.floor((Date.now() - started) / 1000)));
        }, 1000));
        return function () {
          clearInterval(timer);
        };
      }, [busy]);

      async function handleRefresh() {
        if (sessionKey === "" || refreshingRef.current) return;
        refreshingRef.current = true;
        setRefreshing(true);
        setNotice(null);
        setActionError(null);
        try {
          var ok = await loadState(true);
          if (ok) setNotice(makeMessage("dashboard.updated", null, null));
        } finally {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      }

      async function handleReindex() {
        if (sessionKey === "" || busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setNotice(null);
        setActionError(null);
        var nextNotice = null;
        var nextError = null;
        try {
          var response;
          try {
            response = await fetch(API + "/reindex", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ sessionId: sessionKey }),
            });
          } catch (error) {
            nextError = makeMessage("error.requestFailed", { detail: errorMessage(error) }, null);
          }
          if (response) {
            var body = null;
            try {
              body = await response.json();
            } catch (error) {
              body = null;
            }
            if (response.ok === true && body && body.ok === true) {
              nextNotice = rebuildSuccessDescriptor(body) || makeMessage("notice.updated", null, null);
            } else {
              nextError = rebuildErrorDescriptor(body)
                || (response.ok === true
                  ? makeMessage("error.noRebuildResult", null, null)
                  : makeMessage("error.httpStatus", { status: String(response.status) }, null));
            }
          }
        } catch (error) {
          if (nextError === null) nextError = makeMessage("error.requestFailed", { detail: errorMessage(error) }, null);
        }
        if (nextNotice !== null) setNotice(nextNotice);
        if (nextError !== null) setActionError(nextError);
        try {
          await loadState(true);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }

      function dashboardMessage(key, descriptor, style) {
        if (!descriptor) return null;
        var mainText = descriptor.key ? t(descriptor.key, descriptor.params) : descriptor.text;
        var diagnosticText = descriptor.diagnostic
          ? t("error.diagnostic", { detail: descriptor.diagnostic })
          : null;
        var live = style === S.notice
          ? { role: "status", "aria-live": "polite", "aria-atomic": "true" }
          : style === S.error || style === S.message
            ? { role: "alert", "aria-atomic": "true" }
            : {};
        return h("div", Object.assign({ key: key, style: S.block }, live),
          h("div", { style: style }, mainText),
          diagnosticText === null ? null : h("div", { style: S.muted }, diagnosticText));
      }

      var phase = sessionKey === "" ? "error" : view.phase;
      var status = view.status;
      var staleFileCount = view.staleFileCount;
      var staleFileCountTruncated = view.staleFileCountTruncated === true;
      var derived = derivePanelState(view, { surface: "dashboard", available: sessionKey !== "", settled: true, busy: busy, t: t });
      var failure = derived.failure;
      var tone = derived.tone;
      var stateLabel = derived.label;

      var failureBlock = failure
        ? h("div", { key: "dashboard-failure", role: "alert", "aria-atomic": "true", style: S.block },
            h("div", { style: S.failureTitle }, t("dialog.failureTitle")),
            h("div", { style: S.error }, t("error.diagnostic", { detail: failure.message })),
            h("div", { style: S.muted }, t(FAILURE_SOURCE[failure.source] || failure.source) + " · " + formatTime(failure.failedAt)))
        : null;

      var stats = [];
      if (status) {
        stats.push(metaRow("d-indexed-at", t("stats.indexedAt"), formatTime(status.indexedAt)));
        stats.push(metaRow("d-files", t("stats.files"), numberText(status.filesIndexed)));
        stats.push(metaRow("d-nodes", t("stats.symbols"), numberText(status.nodeCount)));
        stats.push(metaRow("d-edges", t("stats.edges"), numberText(status.edgeCount)));
        stats.push(metaRow("d-unresolved", t("stats.unresolved"), numberText(status.unresolvedCount)));
        stats.push(metaRow("d-gaps", t("stats.internalGaps"), numberText(status.unresolvedLikelyInternalCount)));
        stats.push(metaRow("d-minified", t("stats.minified"), numberText(status.filesMinified)));
        var staleValue = isFiniteNumber(staleFileCount)
          ? (staleFileCountTruncated ? "≥" : "") + String(staleFileCount)
          : "—";
        stats.push(metaRow("d-stale", t("stats.stale"), staleValue));
        var engine = engineDetails(status, t);
        if (engine) {
          stats.push(metaRow("d-engine", t("stats.engine"), engine.requested + " → " + engine.actual));
          stats.push(metaRow("d-native", t("stats.rustExtraction"), engine.native));
          stats.push(metaRow("d-fallback", t("stats.jsFallback"), engine.fallback));
          if (engine.reasons !== "") stats.push(metaRow("d-reasons", t("stats.fallbackReasons"), engine.reasons));
        }
        var languages = languageDetails(status);
        if (languages !== null) stats.push(metaRow("d-languages", t("stats.languages"), languages));
      }
      if (view.scope && typeof view.scope.graphId === "string" && view.scope.graphId !== "") {
        stats.push(metaRow("d-graph-id", t("dashboard.graphId"), view.scope.graphId));
      }
      if (view.watch) {
        var watchText = view.watch.watching === true
          ? t("dashboard.watchOn")
          : typeof view.watch.code === "string" && view.watch.code !== ""
            ? t("dashboard.watchDegraded", { code: view.watch.code })
            : t("dashboard.watchOff");
        stats.push(metaRow("d-watch", t("dashboard.watch"), watchText));
        if (isFiniteNumber(view.watch.at)) {
          stats.push(metaRow("d-watch-at", t("dashboard.watchAt"), formatTime(view.watch.at)));
        }
      }

      var scopeRootsBlock = null;
      if (view.scope && Array.isArray(view.scope.roots) && view.scope.roots.length > 0) {
        var rootLines = view.scope.roots.map(function (entry, index) {
          var coverage = typeof entry.coverage === "string" ? entry.coverage : "unindexed";
          var files = coverage === "indexed" && isFiniteNumber(entry.filesIndexed) ? " · " + entry.filesIndexed : "";
          var unavailable = typeof entry.unavailableReason === "string" && entry.unavailableReason !== "" ? " (" + entry.unavailableReason + ")" : "";
          return h("div", { key: entry.rootId || String(index), style: S.pathCode },
            "[" + entry.label + "] " + entry.path + " · " + t("coverage." + coverage) + files + unavailable);
        });
        scopeRootsBlock = h("div", { key: "scope-roots", style: Object.assign({}, S.pathRow, { marginBottom: 0 }) },
          h("span", { style: S.pathLabel }, t("dashboard.roots")),
          rootLines,
          view.scope.partial === true ? h("div", { style: S.muted }, t("dashboard.partial")) : null);
      } else {
        scopeRootsBlock = h("div", { key: "scope-root", style: Object.assign({}, S.pathRow, { marginBottom: 0 }) },
          h("span", { style: S.pathLabel }, t("dashboard.workspace")),
          h("code", { style: S.pathCode }, typeof view.root === "string" && view.root !== "" ? view.root : t("dashboard.noWorkspace")));
      }

      var activityNodes = [];
      var activity = view.activity;
      if (!activity) {
        activityNodes.push(h("div", { key: "activity-unavailable", style: S.muted }, t("dashboard.activityUnavailable")));
      } else {
        activityNodes.push(metaRow("a-total", t("dashboard.totalCalls"), numberText(activity.totalCalls)));
        activityNodes.push(metaRow("a-query", t("dashboard.queryCalls"), numberText(activity.queryCalls)));
        activityNodes.push(metaRow("a-index", t("dashboard.indexCalls"), numberText(activity.indexCalls)));
        activityNodes.push(metaRow("a-failed", t("dashboard.failedCalls"), numberText(activity.failedCalls)));
        activityNodes.push(metaRow("a-inflight", t("dashboard.inFlightCalls"), numberText(activity.inFlightCalls)));
        var lastCallText = activity.lastCallAt === null ? "—" : formatTime(activity.lastCallAt);
        if (activity.lastTool) {
          lastCallText += " · " + activity.lastTool + (activity.lastOperation ? " " + activity.lastOperation : "");
        }
        activityNodes.push(metaRow("a-last", t("dashboard.lastCall"), lastCallText));
        if (activity.totalCalls === 0) {
          activityNodes.push(h("div", { key: "a-empty", style: S.muted }, t("dashboard.noCalls")));
        } else if (activity.calls.length > 0) {
          activityNodes.push(h("div", { key: "a-title", style: S.muted }, t("dashboard.callsTitle")));
          var callNodes = activity.calls.map(function (call, index) {
            var stateText = call.ok === true
              ? t("dashboard.callSuccess")
              : call.ok === false ? t("dashboard.callFailed") : t("dashboard.callRunning");
            var dotColor = call.ok === true ? C.ok : call.ok === false ? C.danger : C.warn;
            var subject = call.subject ? " · " + call.subject : "";
            var metaParts = [
              stateText,
              formatTime(call.startedAt),
              isFiniteNumber(call.durationMs) ? t("dashboard.duration", { ms: String(call.durationMs) }) : "",
              call.background === true ? t("dashboard.background") : "",
            ].filter(function (part) { return part !== ""; }).join(" · ");
            return h("div", { key: "a-call-" + String(call.id) + "-" + String(index), style: S.callRow },
              h("div", { style: S.callMain },
                h("span", { style: Object.assign({}, S.dot, { background: dotColor, marginRight: 6 }) }),
                call.tool + " " + call.operation + subject),
              h("div", { style: S.callMeta }, metaParts),
              call.error ? h("div", { style: S.callError }, call.error) : null);
          });
          activityNodes.push(h("div", { key: "a-calls", style: S.callList }, callNodes));
        }
        activityNodes.push(h("div", { key: "a-note", style: S.muted }, t("dashboard.activityNote")));
      }

      var refreshButton = h(
        "button",
        {
          key: "dashboard-refresh",
          type: "button",
          style: busy || refreshing ? S.btnOff : S.btn,
          disabled: busy || refreshing,
          "aria-busy": refreshing === true,
          onClick: handleRefresh,
        },
        t("dashboard.refreshStatus"),
      );
      var rebuildButton = sessionKey === ""
        ? null
        : h(
            "button",
            {
              key: "dashboard-rebuild",
              type: "button",
              style: busy || refreshing || phase === "loading" ? S.btnOff : S.btn,
              disabled: busy || refreshing || phase === "loading",
              "aria-busy": busy === true,
              onClick: handleReindex,
            },
            busy ? t("action.building") : view.indexed ? t("action.refresh") : t("action.build"),
          );

      return h(
        "div",
        { style: S.dashboard, "data-codegraph-view": "dashboard", "data-codegraph-state": tone },
        h(
          "div",
          { style: S.dashboardHeader },
          h(
            "div",
            { style: S.dashboardHeading },
            h("strong", { style: S.dashboardTitle }, t("dashboard.title")),
            h("span", { style: S.dashboardCaption }, t("dashboard.caption")),
          ),
          h("div", { style: S.dashboardActions }, refreshButton, rebuildButton),
        ),
        sessionKey === "" ? h("div", { key: "dashboard-unavailable", style: S.stateRow },
          h("span", { style: Object.assign({}, S.dot, { background: STATE_COLOR[tone] }) }), stateLabel) : null,
        notice ? dashboardMessage("dashboard-notice", notice, S.notice) : null,
        actionError ? dashboardMessage("dashboard-action-error", actionError, S.error) : null,
        phase === "loading" ? h("div", { style: S.muted }, t("dashboard.loading")) : null,
        busy
          ? h("div", { key: "dashboard-building", role: "status", "aria-live": "polite", style: S.muted },
              t("dialog.building") + (elapsedSeconds > 0 ? " · " + t("dialog.elapsed", { seconds: String(elapsedSeconds) }) : "") + " — " + t("dialog.rebuildElapsedNote"))
          : null,
        sessionKey === ""
          ? null
          : h(
              "div",
              { style: S.cards },
              h(
                "div",
                { key: "graph", style: S.card },
                h("div", { style: S.cardTitle }, t("dashboard.graph")),
                h("div", { style: S.stateRow },
                  h("span", { style: Object.assign({}, S.dot, { background: STATE_COLOR[tone] }) }),
                  stateLabel),
                phase === "error" && view.message ? dashboardMessage("dashboard-state", view.message, S.message) : null,
                failureBlock,
                stats.length > 0 ? h("div", { style: S.stats }, stats) : null,
                asOf !== null ? h("div", { key: "dashboard-as-of", style: S.muted }, t("status.asOf", { time: formatClock(asOf) })) : null,
                scopeRootsBlock,
              ),
              h(
                "div",
                { key: "activity", style: S.card },
                h("div", { style: S.cardTitle }, t("dashboard.activity")),
                h("div", { style: S.stats }, activityNodes),
              ),
            ),
      );
    }

    /**
     * 注册会话底部统计行的图谱状态项。
     *
     * 两处都单独 try/catch：注册抛错会让 DSH 把 web 判成 failed，一个入口不该拖垮整个客户端。
    * session scope 的插槽会自动给组件注入 sessionId 与 useSessions（见 dsh-client-ui-slots 的
    * ScopeStandardProps），所以这里不必再写 inject 工厂。
     *
     * locale 必须作为 Cordis 依赖声明在导出的 inject 里：DSH 会并发启动客户端插件，
     * 在 locale 服务尚未激活时直接用 ctx.get 只能拿到 undefined，于是既不会注册字典，
     * 也不会把命名空间交给 slot，组件只能退回英文。只在注册失败时才降级为无 t 的英文入口。
    */
    function apply(ctx) {
      var locale = typeof ctx.get === "function" ? ctx.get("locale") : undefined;
      var localeReady = false;
      if (locale && typeof locale.register === "function") {
        try {
          var installLocale = function () {
            return locale.register(LOCALE_NAMESPACE, DICTIONARIES);
          };
          if (typeof ctx.effect === "function") ctx.effect(installLocale, "codegraph: panel locale");
          else installLocale();
          localeReady = true;
        } catch (err) {
          console.warn("[codegraph] 注册 panel 本地化字典失败：", err);
        }
      }
      var labelT = translateEnglish;
      if (localeReady && locale && typeof locale.bind === "function") {
        try {
          var bound = locale.bind(LOCALE_NAMESPACE);
          if (typeof bound === "function") labelT = bound;
        } catch (err) {
          console.warn("[codegraph] 绑定 panel 本地化字典失败：", err);
        }
      }
      try {
        ctx.slots.inject("conversation.composer.dock", () => {
          try {
            var params = {
              name: "conversation.composer.dock",
              id: "codegraph",
              order: 2,
            };
            if (localeReady) params.locale = LOCALE_NAMESPACE;
            return ctx.slots.register(
              params,
              CodegraphDockEntry,
            );
          } catch (err) {
            console.warn("[codegraph] 注册 conversation.composer.dock 失败：", err);
            return null;
          }
        });
      } catch (err) {
        console.warn("[codegraph] 注入 conversation.composer.dock 失败：", err);
      }
      try {
        ctx.slots.inject("conversation.view", () => {
          try {
            var viewParams = {
              name: "conversation.view",
              id: "codegraph",
              order: 31,
              label: function () { return labelT("tab.context"); },
            };
            if (localeReady) viewParams.locale = LOCALE_NAMESPACE;
            return ctx.slots.register(viewParams, CodegraphDashboard);
          } catch (err) {
            console.warn("[codegraph] 注册 conversation.view 失败：", err);
            return null;
          }
        });
      } catch (err) {
        console.warn("[codegraph] 注入 conversation.view 失败：", err);
      }
    }

    exports.name = "codegraph-panel-client";
    exports.inject = ["slots", "locale"];
    exports.apply = apply;
    return module.exports;
  },
});