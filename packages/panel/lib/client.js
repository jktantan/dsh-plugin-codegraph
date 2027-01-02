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
    /** /state 读取超时、启动瞬态重试退避与总预算，以及宿主报告构建中时的重读间隔。 */
    const STATE_FETCH_TIMEOUT_MS = 10000;
    const STATE_RETRY_DELAYS_MS = [250, 500, 1000, 2000];
    const STATE_RETRY_BUDGET_MS = 10000;
    const BUILDING_REFRESH_MS = 2000;
    /** 模块级 SWR 缓存的条目上限；按最近写入/读取顺序淘汰最旧会话，避免长时间运行无限增长。 */
    const STATE_CACHE_LIMIT = 32;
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
        "error.timeout": "请求超时",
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
        "error.timeout": "Request timed out",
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

    /** cwd 归一化：trim、统一分隔符、合并重复分隔符、去掉尾部分隔符；保留大小写语义。 */
    function normalizeCwd(value) {
      if (typeof value !== "string") return "";
      var text = value.trim();
      if (text === "") return "";
      text = text.replace(/[\\/]+/g, "/");
      while (text.length > 1 && text.charAt(text.length - 1) === "/") {
        if (/^[A-Za-z]:\/$/.test(text)) break;
        text = text.slice(0, -1);
      }
      return text;
    }

    /**
     * 响应 root 与显式目标是否指向同一目录：POSIX 路径保留大小写语义；Windows 盘符路径
     * 大小写不敏感（宿主会话路由会回显小写规范路径），只在比较时忽略大小写，不改写 cwd 或缓存键。
     */
    function stateRootsEquivalent(left, right) {
      var a = normalizeCwd(left);
      var b = normalizeCwd(right);
      if (a === b) return true;
      var winA = /^[A-Za-z]:\//.test(a);
      var winB = /^[A-Za-z]:\//.test(b);
      return winA && winB && a.toLowerCase() === b.toLowerCase();
    }

    /**
     * SWR 缓存与 in-flight 合并的键：同一 sessionId 也按归一化目标 root 隔离。
     * 无 root 的看板使用空 root 槽位；具名 root 的结果按响应里的真实 root 归档，供无 root 看板回退读取。
     */
    function stateCacheKey(sessionId, root) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var normalizedRoot = normalizeCwd(root);
      if (id !== "") return "session:" + id + "|root:" + normalizedRoot;
      return normalizedRoot === "" ? "" : "root:" + normalizedRoot;
    }

    var stateCache = new Map();
    var stateInFlight = new Map();

    function cachedState(key) {
      if (key === "" || !stateCache.has(key)) return null;
      var entry = stateCache.get(key);
      if (entry === undefined) return null;
      // Map 的插入顺序即 LRU 顺序：读取也视为一次使用，移到最新端。
      stateCache.delete(key);
      stateCache.set(key, entry);
      return entry;
    }

    function cacheState(key, result, at) {
      if (key === "" || !result || result.ok !== true) return;
      // 同 key 更新先删后写，只刷新顺序而不增加条目数。
      stateCache.delete(key);
      stateCache.set(key, { result: result, at: isFiniteNumber(at) ? at : Date.now() });
      while (stateCache.size > STATE_CACHE_LIMIT) {
        var oldest = stateCache.keys().next().value;
        if (oldest === undefined) break;
        stateCache.delete(oldest);
      }
    }

    /**
     * 看板只有 sessionId，没有自己的 root：先查 rootless 槽位；若这个会话只留下
     * 具名 root 的成功缓存，则取最近使用的那个作为 SWR 首屏，之后仍会静默 revalidate。
     */
    function cachedStateForSession(sessionId) {
      var id = typeof sessionId === "string" ? sessionId : "";
      if (id === "") return null;
      var generic = cachedState(stateCacheKey(id, ""));
      if (generic) return generic;
      var prefix = "session:" + id + "|root:";
      var foundKey = null;
      stateCache.forEach(function (entry, key) {
        if (key.indexOf(prefix) === 0 && key.length > prefix.length) foundKey = key;
      });
      return foundKey === null ? null : cachedState(foundKey);
    }

    /**
     * 成功结果归档到哪个 key：显式目标（含 root-only）只在响应 root 归一化后等于目标，或旧宿主
     * 未回显 root 时留在目标槽位；明确不同的 root 返回空串，绝不写入请求目标或覆盖其他条目。
     * 只有 sessionId 的无 root 请求按响应里的真实 root 归档（未回显时留 rootless 槽位）。
     */
    function stateResultCacheKey(requestedKey, sessionId, requestedRoot, result) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var expected = normalizeCwd(requestedRoot);
      var actual = normalizeCwd(result && result.root);
      if (expected !== "") {
        if (actual !== "" && !stateRootsEquivalent(actual, expected)) return "";
        return requestedKey;
      }
      if (id === "" || actual === "") return requestedKey;
      return stateCacheKey(id, actual);
    }

    /**
     * 成功结果是否属于请求目标：只有 sessionId 的无 root 看板接受任意成功结果；显式目标要求
     * 归一化后的响应 root 严格等于目标。响应未回显 root 时按旧宿主兼容视为目标结果。
     */
    function stateResultMatchesRoot(result, expectedRoot) {
      var expected = normalizeCwd(expectedRoot);
      if (expected === "") return true;
      if (!result || result.ok !== true) return false;
      var actual = normalizeCwd(result.root);
      return actual === "" || stateRootsEquivalent(actual, expected);
    }

    /** 测试隔离钩子：清空模块级 SWR 缓存并中止仍挂起的共享请求。 */
    function resetPanelStateCache() {
      stateCache.clear();
      stateInFlight.forEach(function (entry) {
        if (!entry) return;
        entry.cancelled = true;
        entry.subscribers.forEach(function (token) {
          if (token && typeof token === "object") token.stateDetached = true;
        });
        if (entry.controller) {
          try { entry.controller.abort(); } catch (error) {}
        }
      });
      stateInFlight.clear();
    }

    /** 启动或加入一个精确目标 key 的共享请求；原始结果只缓存一次，订阅者各自校验目标。 */
    function startStateRequest(key, root, sessionId) {
      var existing = stateInFlight.get(key);
      if (existing) return existing;
      var id = typeof sessionId === "string" ? sessionId : "";
      var targetRoot = normalizeCwd(root);
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      var entry = {
        key: key,
        sessionId: id,
        targetRoot: targetRoot,
        controller: controller,
        subscribers: new Set(),
        settled: false,
        cancelled: false,
        promise: null,
      };
      entry.promise = fetchState(root, sessionId, { controller: controller }).then(function (result) {
        entry.settled = true;
        entry.subscribers.clear();
        if (stateInFlight.get(key) === entry) stateInFlight.delete(key);
        if (!entry.cancelled && result && result.ok === true) {
          var cacheKey = stateResultCacheKey(key, id, targetRoot, result);
          if (cacheKey !== "") cacheState(cacheKey, result, Date.now());
        }
        return result;
      });
      stateInFlight.set(key, entry);
      return entry;
    }

    /**
     * 同一精确目标的并发请求合并为一个共享 Promise；订阅者按 token 独立分离。
     * 根目录感知的胶囊与只有 sessionId 的看板在「对方目标可能相同」时可以先共享在途请求：
     * 具名 root 只能借用无 root 会话请求的、校验为同一 root 的成功结果；无 root 看板可以借用
     * 任意同会话具名请求的成功结果。借来的终态失败或 root 不匹配绝不当成调用方自己的结论，
     * 而是改发/加入自己的精确请求（旧宿主 404 时胶囊因此仍能回退 ?root=）。
     */
    async function acquireStateRequest(key, root, sessionId, token) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var expectedRoot = normalizeCwd(root);
      var candidate = key === "" ? null : stateInFlight.get(key) || null;
      var borrowed = false;
      if (!candidate) {
        if (expectedRoot !== "" && id !== "") {
          var genericEntry = stateInFlight.get(stateCacheKey(id, ""));
          if (genericEntry && !genericEntry.settled && genericEntry.subscribers.size > 0) {
            candidate = genericEntry;
            borrowed = true;
          }
        } else if (expectedRoot === "" && id !== "") {
          var sibling = null;
          stateInFlight.forEach(function (entry) {
            if (entry && !entry.settled && entry.sessionId === id && entry.targetRoot !== "") sibling = entry;
          });
          if (sibling) {
            candidate = sibling;
            borrowed = true;
          }
        }
      }
      if (!candidate) candidate = startStateRequest(key, root, sessionId);
      candidate.subscribers.add(token);
      var result = await candidate.promise;
      // 原始请求结算时会清空订阅者；显式取消/切 key 的 token 已被标记，不能在这里继续发起回退请求。
      var detached = !!(token && typeof token === "object" && token.stateDetached === true);
      if (borrowed && !detached) {
        if (result && result.ok === true && stateResultMatchesRoot(result, expectedRoot)) return result;
        var own = startStateRequest(key, root, sessionId);
        own.subscribers.add(token);
        result = await own.promise;
      }
      // own 与借用回退后的成功结果都在交给 loadState 渲染/缓存前校验；明确错配按可重试失败处理。
      if (result && result.ok === true && !stateResultMatchesRoot(result, expectedRoot)) {
        return stateFailureResult(makeMessage("error.noStatusResponse", null, null), true);
      }
      return result;
    }

    /** 订阅者离开：只有无人再等时才中止对应共享请求，避免一个入口卸载/切 key 误伤另一个入口。 */
    function detachStateRequest(token) {
      if (token && typeof token === "object") token.stateDetached = true;
      var matches = [];
      stateInFlight.forEach(function (entry, key) {
        if (entry && entry.subscribers.has(token)) matches.push({ key: key, entry: entry });
      });
      for (var index = 0; index < matches.length; index += 1) {
        var key = matches[index].key;
        var entry = matches[index].entry;
        entry.subscribers.delete(token);
        if (entry.subscribers.size === 0 && !entry.settled) {
          entry.cancelled = true;
          if (stateInFlight.get(key) === entry) stateInFlight.delete(key);
          if (entry.controller) {
            try { entry.controller.abort(); } catch (error) {}
          }
        }
      }
    }

    function dockLoadingView(root, sessionId, key) {
      return {
        key: key,
        root: root,
        sessionId: sessionId,
        phase: "loading",
        building: false,
        indexed: false,
        scope: null,
        status: null,
        staleFileCount: null,
        staleFileCountTruncated: false,
        failure: null,
        reason: null,
        message: null,
      };
    }

    function dockViewFromResult(result, root, sessionId, key) {
      var building = result.building === true;
      return {
        key: key,
        root: root,
        sessionId: sessionId,
        phase: building ? "building" : result.indexed === false ? "notBuilt" : "ready",
        building: building,
        indexed: result.indexed !== false,
        scope: result.scope || null,
        status: result.status || null,
        staleFileCount: result.staleFileCount === undefined ? null : result.staleFileCount,
        staleFileCountTruncated: result.staleFileCountTruncated === true,
        failure: result.failure || null,
        reason: null,
        message: null,
      };
    }

    function dockErrorView(result, root, sessionId, key) {
      return {
        key: key,
        root: root,
        sessionId: sessionId,
        phase: "error",
        building: false,
        indexed: false,
        scope: null,
        status: null,
        staleFileCount: null,
        staleFileCountTruncated: false,
        failure: result.failure || null,
        reason: result.reason || null,
        message: result.message || null,
      };
    }

    function dashboardViewFromResult(result, sessionId, key) {
      var building = result.building === true;
      return {
        key: key,
        root: result.root || null,
        sessionId: sessionId,
        phase: building ? "building" : result.indexed === false ? "notBuilt" : "ready",
        building: building,
        indexed: result.indexed !== false,
        scope: result.scope || null,
        status: result.status || null,
        staleFileCount: result.staleFileCount === undefined ? null : result.staleFileCount,
        staleFileCountTruncated: result.staleFileCountTruncated === true,
        failure: result.failure || null,
        activity: result.activity || null,
        watch: result.watch || null,
        reason: null,
        message: null,
      };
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
      // 当前 cacheKey 与 view.key 不一致时一律按未就绪处理，任何一帧都不能把旧会话渲染成已就绪。
      var keyMatches = typeof opts.key !== "string" || (!!view && view.key === opts.key);
      var settled = opts.settled !== false && keyMatches;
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
      if (view.phase === "building" || view.building === true) {
        return { state: "building", tone: "muted", label: t(surface === "dashboard" ? "dashboard.stateBuilding" : "pill.building"), failure: null };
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
     * 失败记录只有在它比最近一次成功索引更新得更晚时才解释为「失败」。旧失败记录不能把已经
     * 重建成功的图谱染红（同毫秒的成功构建也算已恢复）；宿主报告构建中时隐藏旧 failure。
     * 未建图（没有 indexedAt）时任何可读的失败记录都算数。
     */
    function visibleFailure(view) {
      if (!view) return null;
      if (view.phase === "building" || view.building === true) return null;
      var failure = parseFailure(view.failure);
      if (!failure) return null;
      var indexedAt = view.status && view.status.indexedAt;
      if (view.phase === "ready" && isFiniteNumber(indexedAt) && failure.failedAt <= indexedAt) return null;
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
    function stateFailureResult(message, retryable) {
      return {
        ok: false,
        retryable: retryable === true,
        pending: false,
        message: message,
        reason: null,
        failure: null,
        scope: null,
        indexed: false,
        root: null,
        activity: null,
        watch: null,
        building: false,
      };
    }

    function stateFailureIsRetryable(status, descriptor, reason, messageKey) {
      var key = descriptor && typeof descriptor.key === "string" ? descriptor.key : "";
      // 「未建图」是确定的业务状态，不是可重试的启动瞬态；即使旧宿主给它配了 5xx 也立即显示。
      if (key === "panel.stateMissing" || key === "panel.stateLegacy") return false;
      if (messageKey === "panel.stateMissing" || messageKey === "panel.stateLegacy") return false;
      if (isFiniteNumber(status) && status >= 500) return true;
      if (key === "panel.sessionUnavailable" || key === "panel.requestFailed") return true;
      if (messageKey === "panel.sessionUnavailable" || messageKey === "panel.requestFailed") return true;
      return false;
    }

    async function fetchState(root, sessionId, options) {
      var opts = options || {};
      var controller = opts.controller || null;
      if (!controller && typeof AbortController === "function") controller = new AbortController();
      var timeoutMs = isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : STATE_FETCH_TIMEOUT_MS;
      var timer = null;
      var timedOut = false;
      var signal = controller ? controller.signal : undefined;
      var onAbort = null;
      var timeoutPromise = new Promise(function (resolve) {
        // 调用方取消（卸载/切 key/切 root）也必须释放超时计时器；不能依赖底层 fetch 是否尊重 signal。
        function settleAbort() {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          resolve({ aborted: true, timeout: timedOut });
        }
        timer = unrefTimer(setTimeout(function () {
          timer = null;
          timedOut = true;
          if (controller) {
            try { controller.abort(); } catch (error) {}
          }
          resolve({ timeout: true });
        }, timeoutMs));
        if (signal) {
          if (signal.aborted) settleAbort();
          else {
            onAbort = settleAbort;
            signal.addEventListener("abort", onAbort);
          }
        }
      });
      var work = fetchStateInner(root, sessionId, signal).then(function (result) {
        return { result: result };
      }, function (error) {
        return { result: stateFailureResult(makeMessage("error.requestFailed", { detail: errorMessage(error) }, null), true) };
      });
      var winner = await Promise.race([work, timeoutPromise]);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch (error) {}
      }
      if (winner.timeout === true) return stateFailureResult(makeMessage("error.timeout", null, null), true);
      if (winner.aborted === true) return stateFailureResult(makeMessage("error.requestFailed", { detail: "aborted" }, null), true);
      return winner.result;
    }

    async function fetchStateInner(root, sessionId, signal) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var first = id !== ""
        ? await requestState(API + "/state?sessionId=" + encodeURIComponent(id), signal)
        : null;
      var hasRoot = typeof root === "string" && normalizeCwd(root) !== "";
      var useFirst = first !== null && (first.retryWithRoot !== true || !hasRoot);
      var answer = useFirst ? first : await requestState(API + "/state?root=" + encodeURIComponent(normalizeCwd(root)), signal);
      if (answer.networkError) {
        return stateFailureResult(makeMessage("error.requestFailed", { detail: errorMessage(answer.networkError) }, null), true);
      }
      var response = answer.response;
      var body = answer.body;
      var parseFailed = answer.parseFailed;
      var bodyObject = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      if (parseFailed) {
        if (response.ok === true) {
          return stateFailureResult(makeMessage("error.noStatusResponse", null, null), true);
        }
        var parseDescriptor = makeMessage("error.httpStatus", { status: String(response.status) }, null);
        return stateFailureResult(parseDescriptor, stateFailureIsRetryable(response.status, parseDescriptor, null, null));
      }
      if (response.ok === true) {
        if (bodyObject && bodyObject.ok === true) {
          var scopeValue = bodyObject.scope && typeof bodyObject.scope === "object" && !Array.isArray(bodyObject.scope) && bodyObject.scope.kind === "graph"
            ? bodyObject.scope
            : null;
          var statusValue = bodyObject.status && typeof bodyObject.status === "object" && !Array.isArray(bodyObject.status)
            ? bodyObject.status
            : null;
          var building = bodyObject.building === true;
          var activityValue = parseActivity(bodyObject.activity);
          var watchValue = parseWatch(bodyObject.watch);
          var failureValue = parseFailure(bodyObject.failure);
          if (building) {
            return {
              ok: true,
              indexed: bodyObject.indexed !== false,
              status: statusValue,
              scope: scopeValue,
              root: typeof bodyObject.root === "string" ? bodyObject.root : root,
              staleFileCount: isFiniteNumber(bodyObject.staleFileCount) ? bodyObject.staleFileCount : null,
              staleFileCountTruncated: bodyObject.staleFileCountTruncated === true,
              failure: failureValue,
              activity: activityValue,
              watch: watchValue,
              building: true,
            };
          }
          if (scopeValue !== null && bodyObject.indexed === false) {
            return {
              ok: true,
              indexed: false,
              status: null,
              scope: scopeValue,
              root: typeof bodyObject.root === "string" ? bodyObject.root : root,
              staleFileCount: null,
              staleFileCountTruncated: false,
              failure: failureValue,
              activity: activityValue,
              watch: watchValue,
              building: false,
            };
          }
          if (statusValue !== null) {
            return {
              ok: true,
              indexed: true,
              status: statusValue,
              scope: scopeValue,
              root: typeof bodyObject.root === "string" ? bodyObject.root : root,
              staleFileCount: isFiniteNumber(bodyObject.staleFileCount) ? bodyObject.staleFileCount : null,
              staleFileCountTruncated: bodyObject.staleFileCountTruncated === true,
              failure: failureValue,
              activity: activityValue,
              watch: watchValue,
              building: false,
            };
          }
          // indexed:true 但 status 缺失（构建发布窗口的防御性兼容）：视为同步中并自动重试。
          var missingStatus = makeMessage("error.noStatusResponse", null, null);
          return {
            ok: false,
            retryable: true,
            pending: true,
            message: missingStatus,
            reason: null,
            failure: failureValue,
            scope: scopeValue,
            indexed: false,
            root: typeof bodyObject.root === "string" ? bodyObject.root : root,
            activity: activityValue,
            watch: watchValue,
            building: false,
          };
        }
        if (bodyObject && bodyObject.ok === false) {
          var legacyMessage = typeof bodyObject.message === "string" ? bodyObject.message : "";
          var stateReason = classifyReason(bodyObject.reason, legacyMessage);
          var stateDescriptor = stateErrorDescriptor(bodyObject, stateReason) || makeMessage("error.noStatusResponse", null, null);
          var stateRetryable = stateFailureIsRetryable(response.status, stateDescriptor, stateReason, bodyObject.messageKey);
          return {
            ok: false,
            retryable: stateRetryable,
            pending: false,
            message: stateDescriptor,
            reason: stateReason,
            failure: parseFailure(bodyObject.failure),
            scope: null,
            indexed: false,
            root: typeof bodyObject.root === "string" ? bodyObject.root : null,
            activity: parseActivity(bodyObject.activity),
            watch: parseWatch(bodyObject.watch),
            building: false,
          };
        }
        if (bodyObject === null || bodyObject.ok !== true) {
          return stateFailureResult(makeMessage("error.noStatusResponse", null, null), true);
        }
      }
      var rawMessage = bodyObject && typeof bodyObject.message === "string" && bodyObject.message !== ""
        ? bodyObject.message
        : "";
      var responseReason = classifyReason(bodyObject && bodyObject.reason, rawMessage);
      var responseDescriptor = stateErrorDescriptor(bodyObject, responseReason)
        || (rawMessage ? rawDescriptor(rawMessage) : makeMessage("error.httpStatus", { status: String(response.status) }, null));
      var responseRetryable = stateFailureIsRetryable(response.status, responseDescriptor, responseReason, bodyObject && bodyObject.messageKey);
      return {
        ok: false,
        retryable: responseRetryable,
        pending: false,
        message: responseDescriptor,
        reason: responseReason,
        failure: parseFailure(bodyObject && bodyObject.failure),
        scope: null,
        indexed: false,
        root: typeof bodyObject === "object" && bodyObject !== null && typeof bodyObject.root === "string" ? bodyObject.root : null,
        activity: null,
        watch: null,
        building: false,
      };
    }

    /** Perform one state request; network failures become a structured error instead of throwing. */
    async function requestState(url, signal) {
      var response;
      try {
        response = signal ? await fetch(url, { signal: signal }) : await fetch(url);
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
      var root = normalizeCwd(cwd);
      var sessionKey = typeof sessionId === "string" ? sessionId : "";
      var cacheKey = stateCacheKey(sessionKey, root);
      var cachedInitial = cachedState(cacheKey);

      var [storedView, setView] = useState(() => cachedInitial
        ? dockViewFromResult(cachedInitial.result, root, sessionKey, cacheKey)
        : dockLoadingView(root, sessionKey, cacheKey));
      var [busy, setBusy] = useState(false);
      var [open, setOpen] = useState(false);
      var [notice, setNotice] = useState(null);
      var [actionError, setActionError] = useState(null);
      var [asOf, setAsOf] = useState(() => cachedInitial ? cachedInitial.at : null);
      var [elapsedSeconds, setElapsedSeconds] = useState(0);
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var inFlightRef = useRef(false);
      var lastLoadRef = useRef(0);
      var loadStateRef = useRef(null);
      var activeRequestRef = useRef(null);
      var retryTimerRef = useRef(null);
      var retryCountRef = useRef(0);
      var retryStartedAtRef = useRef(null);
      var retryPausedAtRef = useRef(null);
      var stateTimerPausedRef = useRef(null);
      var stateTimerKindRef = useRef(null);
      var stateTimerDelayRef = useRef(null);
      var anchorRef = useRef(null);
      var triggerRef = useRef(null);
      var dialogRef = useRef(null);
      var portalRef = useRef(null);

      function clearArmedTimer() {
        if (retryTimerRef.current !== null) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        stateTimerKindRef.current = null;
        stateTimerDelayRef.current = null;
      }

      function clearRetryTimer() {
        clearArmedTimer();
        stateTimerPausedRef.current = null;
      }

      function resetRetryBudget() {
        clearRetryTimer();
        retryCountRef.current = 0;
        retryStartedAtRef.current = null;
        retryPausedAtRef.current = null;
      }

      function cancelActiveRequest() {
        var active = activeRequestRef.current;
        if (active) {
          activeRequestRef.current = null;
          detachStateRequest(active.token);
        }
        inFlightRef.current = false;
      }

      /** 隐藏期间冻结退避预算的时钟：只累计页面可见时的活跃耗时。 */
      function retryActiveNow() {
        return retryPausedAtRef.current === null ? Date.now() : retryPausedAtRef.current;
      }

      function scheduleStateTimer(delay, targetRoot, targetSessionId, kind) {
        clearArmedTimer();
        var timerKind = kind === "building" ? "building" : "retry";
        var pausedPlan = { kind: timerKind, delay: delay, targetRoot: targetRoot, targetSessionId: targetSessionId };
        if (!documentIsVisible()) {
          // 隐藏页绝不保留 retry/构建刷新定时器；只记住计划，等恢复可见后继续。
          stateTimerPausedRef.current = pausedPlan;
          if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
          return;
        }
        stateTimerPausedRef.current = null;
        stateTimerKindRef.current = timerKind;
        stateTimerDelayRef.current = delay;
        retryTimerRef.current = unrefTimer(setTimeout(function () {
          retryTimerRef.current = null;
          stateTimerKindRef.current = null;
          stateTimerDelayRef.current = null;
          if (!documentIsVisible()) {
            stateTimerPausedRef.current = pausedPlan;
            if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
            return;
          }
          // 仅当写操作占用时稍后再读；计划中的重试/构建刷新延迟本身不能被本次 loadState 尚未执行的 finally 缩短。
          if (busyRef.current) {
            scheduleStateTimer(Math.min(delay, 250), targetRoot, targetSessionId, timerKind);
            return;
          }
          if (typeof loadStateRef.current === "function") loadStateRef.current(targetRoot, true, targetSessionId);
        }, delay));
      }

      /** 隐藏：清掉已武装的 retry/building 定时器并冻结预算时钟，不丢弃待恢复的计划。 */
      function pauseStateTimer() {
        var kind = stateTimerKindRef.current;
        var delay = stateTimerDelayRef.current;
        var armed = retryTimerRef.current !== null;
        clearArmedTimer();
        if (armed && kind !== null) {
          stateTimerPausedRef.current = { kind: kind, delay: delay, targetRoot: root, targetSessionId: sessionKey };
        }
        if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
      }

      /** 恢复可见：把隐藏时长从退避预算中扣除，并重新武装隐藏前待执行的刷新/重试。 */
      function resumeStateTimer() {
        var now = Date.now();
        if (retryPausedAtRef.current !== null) {
          if (retryStartedAtRef.current !== null) {
            retryStartedAtRef.current += Math.max(0, now - retryPausedAtRef.current);
          }
          retryPausedAtRef.current = null;
        }
        if (!documentIsVisible()) return;
        var paused = stateTimerPausedRef.current;
        stateTimerPausedRef.current = null;
        if (paused) scheduleStateTimer(paused.delay, paused.targetRoot, paused.targetSessionId, paused.kind);
      }

      function planRetryDelay() {
        var now = retryActiveNow();
        if (retryStartedAtRef.current === null) retryStartedAtRef.current = now;
        var count = retryCountRef.current;
        var delay = STATE_RETRY_DELAYS_MS[Math.min(count, STATE_RETRY_DELAYS_MS.length - 1)];
        if (now + delay - retryStartedAtRef.current > STATE_RETRY_BUDGET_MS) return null;
        retryCountRef.current = count + 1;
        return delay;
      }

      async function loadState(targetRoot, quiet, targetSessionId) {
        var key = stateCacheKey(targetSessionId, targetRoot);
        var seq = ++seqRef.current;
        cancelActiveRequest();
        clearRetryTimer();
        inFlightRef.current = true;
        if (!quiet) {
          var cached = cachedState(key);
          if (cached) {
            setAsOf(cached.at);
            setView(dockViewFromResult(cached.result, targetRoot, targetSessionId, key));
          } else {
            setAsOf(null);
            setView(dockLoadingView(targetRoot, targetSessionId, key));
          }
        }
        var token = {};
        activeRequestRef.current = { key: key, token: token };
        try {
          var result = await acquireStateRequest(key, targetRoot, targetSessionId, token);
          if (seqRef.current !== seq) return false;
          // lastLoadRef keeps the 5s focus/visibility throttle meaningful after any completed read.
          lastLoadRef.current = Date.now();
          if (result.ok === true) {
            resetRetryBudget();
            // Only a successful read advances the visible data timestamp; failures keep it unchanged.
            setAsOf(lastLoadRef.current);
            setView(dockViewFromResult(result, targetRoot, targetSessionId, key));
            if (result.building === true) scheduleStateTimer(BUILDING_REFRESH_MS, targetRoot, targetSessionId, "building");
            return true;
          }
          if (result.retryable === true) {
            var retryDelay = planRetryDelay();
            if (retryDelay !== null) {
              setView(function (previous) {
                if (previous && previous.key === key
                  && (previous.phase === "ready" || previous.phase === "notBuilt" || previous.phase === "building")) return previous;
                return dockLoadingView(targetRoot, targetSessionId, key);
              });
              scheduleStateTimer(retryDelay, targetRoot, targetSessionId, "retry");
              return false;
            }
          }
          resetRetryBudget();
          setView(dockErrorView(result, targetRoot, targetSessionId, key));
          return false;
        } finally {
          if (seqRef.current === seq) {
            inFlightRef.current = false;
            if (activeRequestRef.current && activeRequestRef.current.token === token) activeRequestRef.current = null;
          }
        }
      }
      loadStateRef.current = loadState;

      // 刷新、重挂载或切回已缓存的目标时，先渲染上次成功状态；即使 effect 尚未运行也不闪回读取中。
      // 新目标没有缓存时绝不回显上一个 root/session 的 storedView，effect 运行前也保持中性的读取中视图。
      var cachedForRender = storedView && storedView.key === cacheKey ? null : cachedState(cacheKey);
      var view = storedView && storedView.key === cacheKey
        ? storedView
        : cachedForRender ? dockViewFromResult(cachedForRender.result, root, sessionKey, cacheKey) : dockLoadingView(root, sessionKey, cacheKey);

      useEffect(() => {
        lastLoadRef.current = 0;
        resetRetryBudget();
        if (root === "") {
          seqRef.current += 1;
          cancelActiveRequest();
          return undefined;
        }
        loadState(root, false, sessionKey);
        return function () {
          clearRetryTimer();
          seqRef.current += 1;
          cancelActiveRequest();
        };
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
          if (documentIsVisible()) {
            resumeStateTimer();
            tick();
          } else {
            clearTimer();
            pauseStateTimer();
          }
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

      var settled = root !== "" && view.key === cacheKey && view.root === root && view.sessionId === sessionKey;
      var viewAsOf = !settled ? null : storedView && storedView.key === cacheKey ? asOf : cachedForRender ? cachedForRender.at : null;
      var dialogNotice = settled ? notice : null;
      var dialogActionError = settled ? actionError : null;
      var phase = root === "" ? "workspace" : settled ? view.phase : "loading";
      var status = settled ? view.status : null;
      var staleFileCount = settled ? view.staleFileCount : null;
      var staleFileCountTruncated = settled ? view.staleFileCountTruncated === true : false;
      var derived = derivePanelState(view, { surface: "dock", available: root !== "", settled: settled, key: cacheKey, busy: busy, t: t });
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
        phase === "building" && !busy
          ? h("div", { style: S.block }, h("div", { style: S.muted }, t("dialog.building")))
          : null,
        dialogNotice
          ? messageBlock("notice", dialogNotice, S.notice)
          : null,
        dialogActionError
          ? messageBlock("action-error", dialogActionError, S.error)
          : null,
        busy
          ? h("div", { style: S.block },
              h("div", { style: S.muted }, t("dialog.building") + (elapsedSeconds > 0 ? " · " + t("dialog.elapsed", { seconds: String(elapsedSeconds) }) : "")),
              h("div", { style: S.muted }, t("dialog.rebuildElapsedNote")))
          : null,
        stats.length > 0 ? h("div", { style: S.stats }, stats) : null,
        viewAsOf !== null ? h("div", { style: S.muted }, t("status.asOf", { time: formatClock(viewAsOf) })) : null,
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
        viewAsOf,
        dialogNotice,
        dialogActionError,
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
      var cacheKey = stateCacheKey(sessionKey, "");
      var cachedInitial = cachedStateForSession(sessionKey);

      function makeView(phase, message) {
        return {
          key: cacheKey,
          root: null,
          sessionId: sessionKey,
          phase: phase,
          building: false,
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

      var [storedView, setView] = useState(function () {
        if (sessionKey === "") return makeView("error", makeMessage("dashboard.noSession", null, null));
        return cachedInitial
          ? dashboardViewFromResult(cachedInitial.result, sessionKey, cacheKey)
          : makeView("loading", null);
      });
      var [busy, setBusy] = useState(false);
      var [notice, setNotice] = useState(null);
      var [actionError, setActionError] = useState(null);
      var [asOf, setAsOf] = useState(function () { return cachedInitial ? cachedInitial.at : null; });
      var [elapsedSeconds, setElapsedSeconds] = useState(0);
      var [refreshing, setRefreshing] = useState(false);
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var inFlightRef = useRef(false);
      var refreshingRef = useRef(false);
      var lastLoadRef = useRef(0);
      var loadStateRef = useRef(null);
      var activeRequestRef = useRef(null);
      var retryTimerRef = useRef(null);
      var retryCountRef = useRef(0);
      var retryStartedAtRef = useRef(null);
      var retryPausedAtRef = useRef(null);
      var stateTimerPausedRef = useRef(null);
      var stateTimerKindRef = useRef(null);
      var stateTimerDelayRef = useRef(null);

      function clearArmedTimer() {
        if (retryTimerRef.current !== null) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        stateTimerKindRef.current = null;
        stateTimerDelayRef.current = null;
      }

      function clearRetryTimer() {
        clearArmedTimer();
        stateTimerPausedRef.current = null;
      }

      function resetRetryBudget() {
        clearRetryTimer();
        retryCountRef.current = 0;
        retryStartedAtRef.current = null;
        retryPausedAtRef.current = null;
      }

      function cancelActiveRequest() {
        var active = activeRequestRef.current;
        if (active) {
          activeRequestRef.current = null;
          detachStateRequest(active.token);
        }
        inFlightRef.current = false;
      }

      /** 隐藏期间冻结退避预算的时钟：只累计页面可见时的活跃耗时。 */
      function retryActiveNow() {
        return retryPausedAtRef.current === null ? Date.now() : retryPausedAtRef.current;
      }

      function scheduleStateTimer(delay, kind) {
        clearArmedTimer();
        var timerKind = kind === "building" ? "building" : "retry";
        var pausedPlan = { kind: timerKind, delay: delay };
        if (!documentIsVisible()) {
          stateTimerPausedRef.current = pausedPlan;
          if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
          return;
        }
        stateTimerPausedRef.current = null;
        stateTimerKindRef.current = timerKind;
        stateTimerDelayRef.current = delay;
        retryTimerRef.current = unrefTimer(setTimeout(function () {
          retryTimerRef.current = null;
          stateTimerKindRef.current = null;
          stateTimerDelayRef.current = null;
          if (!documentIsVisible()) {
            stateTimerPausedRef.current = pausedPlan;
            if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
            return;
          }
          // 用户刷新/重建正在进行时让路；不要因本次 loadState 还在 finally 前就缩短退避。
          if (busyRef.current || refreshingRef.current) {
            scheduleStateTimer(Math.min(delay, 250), timerKind);
            return;
          }
          if (typeof loadStateRef.current === "function") loadStateRef.current(true);
        }, delay));
      }

      /** 隐藏：清掉已武装的 retry/building 定时器并冻结预算时钟，待恢复可见后继续。 */
      function pauseStateTimer() {
        var kind = stateTimerKindRef.current;
        var delay = stateTimerDelayRef.current;
        var armed = retryTimerRef.current !== null;
        clearArmedTimer();
        if (armed && kind !== null) stateTimerPausedRef.current = { kind: kind, delay: delay };
        if (retryPausedAtRef.current === null) retryPausedAtRef.current = Date.now();
      }

      /** 恢复可见：把隐藏时长从退避预算中扣除，并重新武装隐藏前待执行的刷新/重试。 */
      function resumeStateTimer() {
        var now = Date.now();
        if (retryPausedAtRef.current !== null) {
          if (retryStartedAtRef.current !== null) {
            retryStartedAtRef.current += Math.max(0, now - retryPausedAtRef.current);
          }
          retryPausedAtRef.current = null;
        }
        if (!documentIsVisible()) return;
        var paused = stateTimerPausedRef.current;
        stateTimerPausedRef.current = null;
        if (paused) scheduleStateTimer(paused.delay, paused.kind);
      }

      function planRetryDelay() {
        var now = retryActiveNow();
        if (retryStartedAtRef.current === null) retryStartedAtRef.current = now;
        var count = retryCountRef.current;
        var delay = STATE_RETRY_DELAYS_MS[Math.min(count, STATE_RETRY_DELAYS_MS.length - 1)];
        if (now + delay - retryStartedAtRef.current > STATE_RETRY_BUDGET_MS) return null;
        retryCountRef.current = count + 1;
        return delay;
      }

      async function loadState(quiet) {
        if (sessionKey === "") {
          seqRef.current += 1;
          cancelActiveRequest();
          clearRetryTimer();
          setAsOf(null);
          setView(makeView("error", makeMessage("dashboard.noSession", null, null)));
          return false;
        }
        var seq = ++seqRef.current;
        cancelActiveRequest();
        clearRetryTimer();
        inFlightRef.current = true;
        if (!quiet) {
          var cached = cachedStateForSession(sessionKey);
          if (cached) {
            setAsOf(cached.at);
            setView(dashboardViewFromResult(cached.result, sessionKey, cacheKey));
          } else {
            setAsOf(null);
            setView(makeView("loading", null));
          }
        }
        var token = {};
        activeRequestRef.current = { key: cacheKey, token: token };
        try {
          var result = await acquireStateRequest(cacheKey, "", sessionKey, token);
          if (seq !== seqRef.current) return false;
          // lastLoadRef keeps the 5s focus/visibility throttle meaningful after any completed read.
          lastLoadRef.current = Date.now();
          if (result.ok === true) {
            resetRetryBudget();
            // Only a successful read advances the visible data timestamp; failures keep it unchanged.
            setAsOf(lastLoadRef.current);
            setView(dashboardViewFromResult(result, sessionKey, cacheKey));
            if (result.building === true) scheduleStateTimer(BUILDING_REFRESH_MS, "building");
            return true;
          }
          if (result.retryable === true) {
            var retryDelay = planRetryDelay();
            if (retryDelay !== null) {
              setView(function (previous) {
                if (previous && previous.key === cacheKey
                  && (previous.phase === "ready" || previous.phase === "notBuilt" || previous.phase === "building")) return previous;
                return makeView("loading", null);
              });
              scheduleStateTimer(retryDelay, "retry");
              return false;
            }
          }
          resetRetryBudget();
          setView(Object.assign(makeView("error", result.message || null), {
            root: result.root || null,
            failure: result.failure || null,
            activity: result.activity || null,
            watch: result.watch || null,
            reason: result.reason || null,
          }));
          return false;
        } finally {
          if (seqRef.current === seq) {
            inFlightRef.current = false;
            if (activeRequestRef.current && activeRequestRef.current.token === token) activeRequestRef.current = null;
          }
        }
      }
      loadStateRef.current = loadState;

      // 与胶囊共用 SWR：切换会话/切回时先用该会话上次成功的状态，再静默 revalidate。
      // 新 session 无缓存时只显示中性读取中；effect 运行前绝不把上一个会话的 storedView 画出来。
      var cachedForRender = sessionKey !== "" && storedView && storedView.key === cacheKey ? null : cachedStateForSession(sessionKey);
      var view = storedView && storedView.key === cacheKey
        ? storedView
        : cachedForRender ? dashboardViewFromResult(cachedForRender.result, sessionKey, cacheKey)
        : sessionKey === "" ? makeView("error", makeMessage("dashboard.noSession", null, null)) : makeView("loading", null);
      var viewSettled = sessionKey !== "" && view.key === cacheKey;
      var viewAsOf = !viewSettled ? null : storedView && storedView.key === cacheKey ? asOf : cachedForRender ? cachedForRender.at : null;
      var viewNotice = viewSettled ? notice : null;
      var viewActionError = viewSettled ? actionError : null;

      useEffect(function () {
        lastLoadRef.current = 0;
        resetRetryBudget();
        setNotice(null);
        setActionError(null);
        if (sessionKey === "") {
          seqRef.current += 1;
          cancelActiveRequest();
          setAsOf(null);
          setView(makeView("error", makeMessage("dashboard.noSession", null, null)));
          return undefined;
        }
        loadState(false);
        return function () {
          clearRetryTimer();
          seqRef.current += 1;
          cancelActiveRequest();
        };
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
          if (documentIsVisible()) {
            resumeStateTimer();
            tick();
          } else {
            clearTimer();
            pauseStateTimer();
          }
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
      var derived = derivePanelState(view, { surface: "dashboard", available: sessionKey !== "", settled: viewSettled, key: cacheKey, busy: busy, t: t });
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
        viewNotice ? dashboardMessage("dashboard-notice", viewNotice, S.notice) : null,
        viewActionError ? dashboardMessage("dashboard-action-error", viewActionError, S.error) : null,
        phase === "loading" ? h("div", { style: S.muted }, t("dashboard.loading")) : null,
        phase === "building" && !busy
          ? h("div", { key: "dashboard-remote-building", role: "status", style: S.muted }, t("dialog.building"))
          : null,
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
                viewAsOf !== null ? h("div", { key: "dashboard-as-of", style: S.muted }, t("status.asOf", { time: formatClock(viewAsOf) })) : null,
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
    // 测试隔离钩子：清空模块级 SWR 缓存并中止挂起的共享请求；正常运行时不调用。
    exports.__resetPanelStateCache = resetPanelStateCache;
    exports.__resetPanelCache = resetPanelStateCache;
    return module.exports;
  },
});