/**
 * dsh-plugin-structgraph-panel · 浏览器端入口：会话底部输入区统计行的图谱状态胶囊
 *
 * 本包没有构建步骤：宿主把客户端模块下发给浏览器，这里走 CJS factory 包装，靠宿主注入的
 * require 取 react / react-dom。入口挂在 conversation.composer.dock（与 token/命中率统计同一
 * 行），默认读取当前会话的 cwd，不再让用户手输目录，也不再注册设置页。
 *
 * 数据全走同源 /dsh-plugin-structgraph/api/*：打开弹层、切换工作区和点击刷新/建图时读取；
 * 不轮询，也不缓存状态。状态胶囊与弹层分离，弹层经 portal 挂到 document.body，避免被底部
 * 栏的 overflow 或层叠上下文裁掉。React 元素按显示所需的状态做记忆化，内容不变时不重复
 * 创建 portal；内容变化时重建，因此显示始终来自最新一次 /state 或 /reindex 的结果。
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-structgraph-panel",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const ReactDOM = require("react-dom");
    const h = React.createElement;
    const { useState, useRef, useEffect } = React;

    /** 宿主侧路由前缀；改这里要同步改 packages/tool/src/panel.ts */
    const API = "/dsh-plugin-structgraph/api";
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

    /** 胶囊状态点颜色：与 data-structgraph-state 的 ok/warn/muted/danger 一一对应 */
    const STATE_COLOR = { ok: C.ok, warn: C.warn, muted: C.tertiary, danger: C.danger };

    /** 抽取引擎回退原因的展示顺序与中文标签 */
    const FALLBACK_REASONS = [
      ["disabled", "已禁用"],
      ["unavailable", "原生不可用"],
      ["callFailed", "调用失败"],
      ["invalidResponse", "响应无效"],
      ["declined", "解析拒绝"],
      ["unsupportedLanguage", "不支持的语言"],
    ];

    /** 最近失败的来源标签 */
    const FAILURE_SOURCE = { auto: "自动索引", tool: "工具调用", watch: "文件监听" };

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
    function engineDetails(status) {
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
            if (count > 0) reasons.push(label + " " + count);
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

    /**
     * 读一次 /state，把 HTTP/解析/网络错误都收敛成一个结构。成功响应里 freshness 缺席
     * （旧宿主）时给 null，而不是 0——「不知道」与「没有待更新文件」必须能区分。
     */
    async function fetchState(root) {
      var response;
      try {
        response = await fetch(API + "/state?root=" + encodeURIComponent(root));
      } catch (error) {
        return { ok: false, message: "请求失败：" + errorMessage(error), reason: null, failure: null };
      }
      var body = null;
      var parseFailed = false;
      try {
        body = await response.json();
      } catch (error) {
        parseFailed = true;
      }
      var bodyObject = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      if (parseFailed) {
        if (response.ok === true) {
          return { ok: false, message: "宿主没有返回索引状态", reason: null, failure: null };
        }
        return { ok: false, message: "HTTP " + String(response.status), reason: null, failure: null };
      }
      if (response.ok === true) {
        if (bodyObject && bodyObject.ok === true
          && bodyObject.status && typeof bodyObject.status === "object" && !Array.isArray(bodyObject.status)) {
          return {
            ok: true,
            status: bodyObject.status,
            staleFileCount: isFiniteNumber(bodyObject.staleFileCount) ? bodyObject.staleFileCount : null,
            staleFileCountTruncated: bodyObject.staleFileCountTruncated === true,
            failure: parseFailure(bodyObject.failure),
          };
        }
        if (bodyObject && bodyObject.ok === false) {
          var okMessage = typeof bodyObject.message === "string" && bodyObject.message !== ""
            ? bodyObject.message
            : "宿主没有返回索引状态";
          return {
            ok: false,
            message: okMessage,
            reason: classifyReason(bodyObject.reason, okMessage),
            failure: parseFailure(bodyObject.failure),
          };
        }
        return { ok: false, message: "宿主没有返回索引状态", reason: null, failure: null };
      }
      var message = bodyObject && typeof bodyObject.message === "string" && bodyObject.message !== ""
        ? bodyObject.message
        : "HTTP " + String(response.status);
      return {
        ok: false,
        message: message,
        reason: classifyReason(bodyObject && bodyObject.reason, message),
        failure: parseFailure(bodyObject && bodyObject.failure),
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
    function StructgraphDockEntry(props) {
      var sessionId = props && props.sessionId;
      var useSessions = props && props.useSessions;
      var cwd = useSessions((state) => {
        var session = state && state.byId ? state.byId[sessionId] : undefined;
        return session ? session.cwd : undefined;
      });
      var root = typeof cwd === "string" ? cwd.trim() : "";

      var [view, setView] = useState(() => ({
        root: null,
        phase: "loading",
        status: null,
        staleFileCount: null,
        staleFileCountTruncated: false,
        failure: null,
        reason: null,
        message: null,
      }));
      var [busy, setBusy] = useState(false);
      var [open, setOpen] = useState(false);
      var [notice, setNotice] = useState("");
      var [actionError, setActionError] = useState("");
      var seqRef = useRef(0);
      var busyRef = useRef(false);
      var anchorRef = useRef(null);
      var dialogRef = useRef(null);
      var portalRef = useRef(null);

      async function loadState(targetRoot, quiet) {
        var seq = ++seqRef.current;
        if (!quiet) {
          setView({
            root: targetRoot,
            phase: "loading",
            status: null,
            staleFileCount: null,
            staleFileCountTruncated: false,
            failure: null,
            reason: null,
            message: null,
          });
        }
        var result = await fetchState(targetRoot);
        if (seqRef.current !== seq) return;
        if (result.ok) {
          setView({
            root: targetRoot,
            phase: "ready",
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
            phase: "error",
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
        loadState(root, false);
      }, [root]);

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
        if (!open && root !== "") loadState(root, true);
        setOpen(!open);
      }

      async function handleReindex() {
        if (root === "" || busyRef.current) return;
        var target = root;
        busyRef.current = true;
        setBusy(true);
        setNotice("");
        setActionError("");
        var noticeText = "";
        var errorText = "";
        try {
          var response;
          try {
            response = await fetch(API + "/reindex", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ root: target }),
            });
          } catch (error) {
            errorText = "请求失败：" + errorMessage(error);
          }
          if (response) {
            var body = null;
            try {
              body = await response.json();
            } catch (error) {
              body = null;
            }
            if (response.ok === true && body && body.ok === true) {
              noticeText = typeof body.message === "string" && body.message !== "" ? body.message : "索引已更新";
            } else if (body && typeof body.message === "string" && body.message !== "") {
              errorText = body.message;
            } else if (response.ok === true) {
              errorText = "宿主没有返回重建结果";
            } else {
              errorText = "HTTP " + String(response.status);
            }
          }
        } catch (error) {
          if (errorText === "") errorText = "请求失败：" + errorMessage(error);
        }
        if (noticeText !== "") setNotice(noticeText);
        if (errorText !== "") setActionError(errorText);
        try {
          await loadState(target, true);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }

      var settled = root !== "" && view.root === root;
      var phase = root === "" ? "workspace" : settled ? view.phase : "loading";
      var status = settled ? view.status : null;
      var staleFileCount = settled ? view.staleFileCount : null;
      var staleFileCountTruncated = settled ? view.staleFileCountTruncated === true : false;
      var failure = settled ? visibleFailure(view) : null;
      var notBuilt = root !== "" && phase === "error"
        && (view.reason === "missing" || view.reason === "legacy") && failure === null;

      var tone = "muted";
      var label = "图谱 未建立";
      if (busy) {
        label = "图谱 构建中…";
      } else if (root === "") {
        tone = "muted";
        label = "图谱 未建立";
      } else if (phase === "loading") {
        tone = "muted";
        label = "图谱 读取中…";
      } else if (notBuilt) {
        tone = "muted";
        label = "图谱 未建立";
      } else if (phase === "ready" && status && failure === null) {
        if (isFiniteNumber(staleFileCount) && staleFileCount > 0) {
          tone = "warn";
          label = "图谱 " + numberText(status.nodeCount) + " 符号 · "
            + (staleFileCountTruncated ? "≥" : "") + staleFileCount + " 文件待更新";
        } else {
          tone = "ok";
          label = "图谱 " + numberText(status.nodeCount) + " 符号";
        }
      } else {
        tone = "danger";
        label = "图谱 失败";
      }

      var action = null;
      if (root !== "" && phase !== "loading") {
        if (status) {
          action = "refresh";
        } else if (phase === "error" && (view.reason === "missing" || view.reason === "legacy")) {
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
        stats.push(metaRow("indexed-at", "索引时间", formatTime(status.indexedAt)));
        stats.push(metaRow("files", "文件", numberText(status.filesIndexed)));
        stats.push(metaRow("nodes", "符号", numberText(status.nodeCount)));
        stats.push(metaRow("edges", "边", numberText(status.edgeCount)));
        stats.push(metaRow("unresolved", "未解析", numberText(status.unresolvedCount)));
        stats.push(metaRow("internal-gaps", "疑似内部缺口", numberText(status.unresolvedLikelyInternalCount)));
        stats.push(metaRow("minified", "跳过生成文件", numberText(status.filesMinified)));
        var staleValue = isFiniteNumber(staleFileCount)
          ? (staleFileCountTruncated ? "≥" : "") + String(staleFileCount)
          : "—";
        stats.push(metaRow("stale", "待更新文件", staleValue));
        var engine = engineDetails(status);
        if (engine) {
          stats.push(metaRow("engine", "抽取引擎", engine.requested + " → " + engine.actual));
          stats.push(metaRow("native", "Rust 抽取", engine.native));
          stats.push(metaRow("fallback", "JS 回退", engine.fallback));
          if (engine.reasons !== "") stats.push(metaRow("reasons", "回退原因", engine.reasons));
        }
        var languages = languageDetails(status);
        if (languages !== null) stats.push(metaRow("languages", "语言分布", languages));
      }

      var failureBlock = failure
        ? h(
            "div",
            { style: S.block },
            h("div", { style: S.failureTitle }, "最近失败原因"),
            h("div", { style: S.error }, failure.message),
            h("div", { style: S.muted }, (FAILURE_SOURCE[failure.source] || failure.source) + " · " + formatTime(failure.failedAt)),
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
            busy ? "构建中…" : action === "build" ? "建立图谱" : "刷新索引",
          );

      var dialogNode = h(
        "div",
        {
          key: "structgraph-dialog",
          ref: dialogRef,
          role: "dialog",
          id: "structgraph-status-dialog",
          "aria-label": "代码图谱",
          style: dialogStyle(),
        },
        h(
          "div",
          { style: S.titleRow },
          h("strong", { style: S.title }, "代码图谱"),
          h("span", { style: S.caption }, "会话工作区"),
        ),
        h(
          "div",
          { style: S.pathRow },
          h("span", { style: S.pathLabel }, "当前工作区"),
          h("code", { style: S.pathCode }, root === "" ? "没有工作区" : root),
        ),
        phase === "error" && view.message
          ? h("div", { style: S.block }, h("div", { style: S.message }, view.message))
          : null,
        phase === "loading"
          ? h("div", { style: S.block }, h("div", { style: S.muted }, "正在读取索引状态…"))
          : null,
        notice !== ""
          ? h("div", { style: S.block }, h("div", { style: S.notice }, notice))
          : null,
        actionError !== ""
          ? h("div", { style: S.block }, h("div", { style: S.error }, actionError))
          : null,
        busy
          ? h("div", { style: S.block }, h("div", { style: S.muted }, "正在构建图谱…"))
          : null,
        stats.length > 0 ? h("div", { style: S.stats }, stats) : null,
        failureBlock,
        actionButton === null ? null : h("div", { style: S.actions }, actionButton),
      );

      var anchor = h(
        "span",
        {
          key: "structgraph-anchor",
          ref: anchorRef,
          "data-composer-stat": "structgraph",
          "data-structgraph-state": tone,
          style: S.anchor,
        },
        h(
          "button",
          {
            type: "button",
            "aria-haspopup": "dialog",
            "aria-expanded": open,
            "aria-controls": "structgraph-status-dialog",
            title: "查看代码图谱状态",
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
        phase,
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
     */
    function apply(ctx) {
      try {
        ctx.slots.inject("conversation.composer.dock", () => {
          try {
            return ctx.slots.register(
              {
                name: "conversation.composer.dock",
                id: "structgraph",
                order: 2,
              },
              StructgraphDockEntry,
            );
          } catch (err) {
            console.warn("[structgraph] 注册 conversation.composer.dock 失败：", err);
            return null;
          }
        });
      } catch (err) {
        console.warn("[structgraph] 注入 conversation.composer.dock 失败：", err);
      }
    }

    exports.name = "structgraph-panel-client";
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  },
});
