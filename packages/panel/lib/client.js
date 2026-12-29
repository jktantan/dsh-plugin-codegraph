/**
 * @jktantan/dsh-plugin-codegraph-panel · 浏览器端入口：会话底部输入区统计行的图谱状态胶囊
 *
 * 本包没有构建步骤：宿主把客户端模块下发给浏览器，这里走 CJS factory 包装，靠宿主注入的
 * require 取 react / react-dom。入口挂在 conversation.composer.dock（与 token/命中率统计同一
 * 行），默认读取当前会话的 cwd，不再让用户手输目录，也不再注册设置页。
 *
 * 数据全走同源 /dsh-plugin-codegraph/api/*：打开弹层、切换工作区和点击刷新/建图时读取；
 * 不轮询，也不缓存状态。状态胶囊与弹层分离，弹层经 portal 挂到 document.body，避免被底部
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
        "dialog.failureTitle": "最近失败原因",
        "action.refresh": "刷新索引",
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
        "panel.stateUnreadable": "索引状态文件无法解析，先跑一次 codegraph_index 重建",
        "panel.stateLegacy": "这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 codegraph_index 重建",
        "panel.stateMissing": "这个工作区还没有索引，先跑一次 codegraph_index",
        "panel.reindexBusy": "这个工作区正在重建",
        "panel.reindexSuccess": "已重建：{files} 文件 / {nodes} 符号",
        "panel.reindexFailed": "索引重建失败",
        "panel.bodyTooLarge": "请求体过大",
        "panel.bodyInvalidJson": "请求体不是合法 JSON",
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
        "dialog.failureTitle": "Latest failure",
        "action.refresh": "Refresh index",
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
        "panel.stateUnreadable": "The index status file could not be read; run codegraph_index to rebuild it",
        "panel.stateLegacy": "This workspace has a legacy index with no status summary; run codegraph_index to rebuild it",
        "panel.stateMissing": "This workspace has no index yet; run codegraph_index first",
        "panel.reindexBusy": "This workspace is already being rebuilt",
        "panel.reindexSuccess": "Rebuilt: {files} files / {nodes} symbols",
        "panel.reindexFailed": "Rebuild failed",
        "panel.bodyTooLarge": "Request body is too large",
        "panel.bodyInvalidJson": "Request body is not valid JSON",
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
     * Read one state response from the host. A session id request is preferred; an older host that
     * rejects it falls back to the legacy explicit-root request so an old panel server keeps working.
     */
    async function fetchState(root, sessionId) {
      var id = typeof sessionId === "string" ? sessionId : "";
      var first = id !== ""
        ? await requestState(API + "/state?sessionId=" + encodeURIComponent(id))
        : null;
      var useFirst = first !== null && first.retryWithRoot !== true;
      var answer = useFirst ? first : await requestState(API + "/state?root=" + encodeURIComponent(root));
      if (answer.networkError) {
        return { ok: false, message: makeMessage("error.requestFailed", { detail: errorMessage(answer.networkError) }, null), reason: null, failure: null, scope: null, indexed: false };
      }
      var response = answer.response;
      var body = answer.body;
      var parseFailed = answer.parseFailed;
      var bodyObject = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      if (parseFailed) {
        if (response.ok === true) {
          return { ok: false, message: makeMessage("error.noStatusResponse", null, null), reason: null, failure: null, scope: null, indexed: false };
        }
        return { ok: false, message: makeMessage("error.httpStatus", { status: String(response.status) }, null), reason: null, failure: null, scope: null, indexed: false };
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
            staleFileCount: null,
            staleFileCountTruncated: false,
            failure: parseFailure(bodyObject.failure),
          };
        }
        if (bodyObject && bodyObject.ok === true
          && bodyObject.status && typeof bodyObject.status === "object" && !Array.isArray(bodyObject.status)) {
          return {
            ok: true,
            indexed: true,
            status: bodyObject.status,
            scope: bodyObject.scope && typeof bodyObject.scope === "object" && bodyObject.scope.kind === "graph" ? bodyObject.scope : null,
            staleFileCount: isFiniteNumber(bodyObject.staleFileCount) ? bodyObject.staleFileCount : null,
            staleFileCountTruncated: bodyObject.staleFileCountTruncated === true,
            failure: parseFailure(bodyObject.failure),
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
          };
        }
        return { ok: false, message: makeMessage("error.noStatusResponse", null, null), reason: null, failure: null, scope: null, indexed: false };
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
      var sessionRejected = response.ok !== true && (response.status === 400 || response.status === 404)
        && bodyObject !== null && (bodyObject.messageKey === "panel.sessionUnavailable" || bodyObject.messageKey === "panel.invalidRoot");
      return { response: response, body: body, parseFailed: parseFailed, retryWithRoot: sessionRejected };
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
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var anchorRef = useRef(null);
      var dialogRef = useRef(null);
      var portalRef = useRef(null);

      async function loadState(targetRoot, quiet, targetSessionId) {
        var seq = ++seqRef.current;
        if (!quiet) {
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
        var result = await fetchState(targetRoot, targetSessionId);
        if (seqRef.current !== seq) return;
        if (result.ok) {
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
      }

      useEffect(() => {
        if (root === "") {
          seqRef.current += 1;
          return;
        }
        loadState(root, false, sessionKey);
      }, [root, sessionKey]);

      useEffect(() => {
        if (!open) return;
        function onKeyDown(event) {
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
      var failure = settled ? visibleFailure(view) : null;
      var notBuilt = root !== "" && (phase === "notBuilt" || (phase === "error"
        && (view.reason === "missing" || view.reason === "legacy"))) && failure === null;

      var tone = "muted";
      var label = t("pill.notBuilt");
      if (busy) {
        label = t("pill.building");
      } else if (root === "") {
        tone = "muted";
        label = t("pill.notBuilt");
      } else if (phase === "loading") {
        tone = "muted";
        label = t("pill.loading");
      } else if (notBuilt) {
        tone = "muted";
        label = t("pill.notBuilt");
      } else if (phase === "ready" && status && failure === null) {
        var symbolText = t(status.nodeCount === 1 ? "pill.symbols.one" : "pill.symbols.other", { count: numberText(status.nodeCount) });
        if (isFiniteNumber(staleFileCount) && staleFileCount > 0) {
          tone = "warn";
          label = symbolText + t(staleFileCount === 1 ? "pill.stale.one" : "pill.stale.other", {
            qualifier: staleFileCountTruncated ? "≥" : "", stale: String(staleFileCount),
          });
        } else {
          tone = "ok";
          label = symbolText;
        }
      } else {
        tone = "danger";
        label = t("pill.failed");
      }

      var action = null;
      if (root !== "" && phase !== "loading") {
        if (status) {
          action = "refresh";
        } else if (phase === "notBuilt" || (phase === "error" && (view.reason === "missing" || view.reason === "legacy"))) {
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
        return h("div", { key: key, style: S.block },
          h("div", { style: style }, mainText),
          diagnosticText === null ? null : h("div", { style: S.muted }, diagnosticText));
      }

      var failureBlock = failure
        ? h(
            "div",
            { style: S.block },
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
          ? h("div", { style: S.block }, h("div", { style: S.muted }, t("dialog.building")))
          : null,
        stats.length > 0 ? h("div", { style: S.stats }, stats) : null,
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
    }

    exports.name = "codegraph-panel-client";
    exports.inject = ["slots", "locale"];
    exports.apply = apply;
    return module.exports;
  },
});