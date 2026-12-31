# @jktantan/dsh-plugin-codegraph-panel

Browser half of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — the graph status pill in the session composer's statistics row and the 「图谱上下文」 (Codegraph context) session dashboard tab with the session's real tool-call activity. Browser only: every number comes from the host's `/dsh-plugin-codegraph/api/*` routes.

本包只在 DSH 客户端里跑，零构建、零 npm 依赖（`react`、`react-dom` 由宿主注入）。`lib/client.js` 通过 `window.__ModuleLoader__.load({ id, factory })` 注册两个会话级入口：

- 向 `conversation.composer.dock` 注册一个列表项（id `codegraph`、order 2），即输入框底部 token 与缓存命中率统计所在那一行的状态胶囊；
- 向 `conversation.view` 注册「图谱上下文」看板标签页（id `codegraph`、order 31、标签键 `tab.context`），展示图状态、各根覆盖与 watcher、最近失败，以及当前会话真实执行过的 `codegraph` / `codegraph_index` 工具调用记录。

这两个插槽都是 DSH 0.4.0-rc.1 的 `session` scope 插槽，由 `@deepseek-ai/dsh-client-ui-conversation` 提供（`package.json` 的 `dsh.client.inject` 已声明）；宿主会自动给组件传入 `sessionId`（看板还接收本地化函数 `t`）。本包始终跟随当前会话的工作区，没有手输路径或 `localStorage`。

「图谱上下文」看板（英文 `Codegraph context`）展示图是否已建立、索引时间、文件 / 符号 / 边 / 未解析 / 疑似内部缺口 / 跳过生成文件数、待更新文件数、提取引擎与语言分布、graphId、各根的标签/路径/覆盖状态与部分覆盖提示、watcher 状态（开启、降级代码或关闭及时间）、最近失败，以及会话调用统计：总数、查询数、索引数、失败数、进行中调用数、最近调用时间/工具/操作和最近已结束的调用。`activity` 缺失（旧宿主或显式 root 响应）时显示“宿主版本未提供调用统计”。看板中的 **刷新状态**（`Refresh status`）只重读 `/state`；**重建索引**（`Rebuild index`，尚无索引时为 **建立图谱** / `Build graph`）触发 `/reindex`，构建期间按钮禁用、完成后重新读取状态。面板读取与刷新不计入调用记录。看板、胶囊、弹层与按钮共用中英文词典。胶囊与看板共用 `derivePanelState()`：未建图且没有失败记录时是弱化的 `notBuilt`，有失败记录时是危险的 `failure`（含已知的本地化失败消息），另区分 `unavailable`、`building` 与就绪状态，避免把读取失败显示成“未建立”。

会话活动只统计真正执行过的模型侧工具调用，进行中的调用只存在于内存中。`activityPersistence: true`（默认）时，tool 包把每个已结束调用按会话原子写入 `$DSH_HOME/codegraph/activity/`（每会话最多 30 条最近已结束调用、64 KiB），宿主重启后从文件恢复计数与最近调用，进行中计数为 0；只有权威会话列表或可读的会话根目录证明会话已不存在、且没有存活见证时才清理对应文件。面板只读取宿主路由暴露的摘要，不直接读写这些文件，也不展示其它会话。旧活动记录仍要求有限的总调用数，但个别计数可能缺失或不是有限数：这些字段保留为 `null` 并显示 `—`，不会补成 0；仅含总调用数的部分旧记录仍可显示已有事实。

## 界面

收起态是同一行的可点状态胶囊，用状态点区分颜色：

| 状态 | 文案 | 状态点 |
| --- | --- | --- |
| 索引最新 | `图谱 N 符号` | 绿 |
| 有过期文件 | `图谱 N 符号 · M 文件待更新`（计数被截断时写 `≥M`） | 黄 |
| 未建图 | `图谱 未建立` | 灰 |
| 构建中 | `图谱 构建中…` | 灰 |
| 失败 | `图谱 失败` | 红 |

读取中的一小段会显示 `图谱 读取中…`；没有会话工作区时显示 `图谱 未建立`。

点击胶囊打开的弹层通过 portal 挂到 `document.body`，显示只读的当前工作区路径（多根会话显示“工作区图谱 · N 个根”、各根的标签/路径/覆盖状态与部分覆盖提示）、索引时间、文件 / 符号 / 边 / 未解析 / 疑似内部缺口 / 跳过生成文件数、待更新文件数、抽取引擎（requested → actual、Rust 抽取数、JS 回退数、回退原因）、语言分布，以及比最近一次索引更新的最近失败原因。没有索引时提供 **建立图谱**（`Build graph`），已有索引时提供 **重建索引**（`Rebuild index`）；构建期间按钮禁用并显示 `构建中…`，完成后重新读取状态。同步重建期间只显示页面真实已等待的秒数，并明确说明它不代表宿主进度。弹层以 `aria-modal="true"` 打开：焦点进入首个可用操作（没有则进入弹层本身），Tab/Shift+Tab 圈闭在弹层内；再点胶囊、按 Escape 或点弹层以外会关闭，关闭或卸载时焦点还回真实触发按钮并清理监听。通知使用 `role="status"`、`aria-live="polite"`、`aria-atomic="true"`，错误使用 `role="alert"`；重建/刷新按钮执行时 `disabled` 且 `aria-busy="true"`。打开弹层与切换工作区会立即重读 `/state`。

胶囊、弹层、按钮、统计字段、失败来源、回退原因、tooltip 与 ARIA 标签都提供中文和英文两套文案（上表为中文示例）。客户端模块把 `locale` 与 `slots` 一起声明为 Cordis 注入依赖，待两者就绪后通过官方浏览器端 `ctx.locale` 服务注册 `dsh-plugin-codegraph.panel` 字典，并在 slot 注册时声明 `locale`，因此切换 DSH 界面语言会即时重渲胶囊与已打开的弹层。面板要求宿主提供客户端 locale 服务（`engines` 要求 DSH `^0.4.0-rc.1`）；若字典注册失败，面板继续工作并回退英文。面向模型的工具不受这里的面板语言影响。

自动刷新只发生在页面可见时：胶囊与看板各自每 30 秒轻量读取 `/state`，`focus`/`visibilitychange` 也触发读取但受 5 秒最小间隔节流；页面隐藏时暂停并清除计时器，卸载时清理计时器与监听。只有成功的读取才更新 `asOf`，弹层/看板显示「数据截至 HH:mm / Data as of HH:mm」；失败不会把旧数据标成新鲜。

## 数据

所有数字都来自宿主半侧的 HTTP 路由，本包自己不开服务、不读磁盘：

| 请求 | 作用 |
| --- | --- |
| `GET /dsh-plugin-codegraph/api/state?root=<abs path>` | 显式单根目标的状态查询，规则与会话目标相同：优先读统一图谱存储的状态与失败记录（`<storeDir>/<graphId>/status.json`、`last-error.json`，`$DSH_HOME/codegraph/workspaces` 或 `workspaceStoreDir`），该目标的统一图谱不存在时才只读回退到旧的 v4 sidecar（`<root>/.codegraph/status.json`，旧布局为 `<root>/.structgraph/status.json`）。成功返回 `{ ok: true, root, status, staleFileCount, staleFileCountTruncated, failure }`，显式 root 请求不带 `activity`；缺少 `root` 或 `root` 非绝对存在目录时返回 400（`panel.invalidRoot`）；错误返回 `{ ok: false, root?, message, reason?, failure?, messageKey?, messageParams?, diagnostic? }` |
| `GET /dsh-plugin-codegraph/api/state?sessionId=<id>` | 按当前会话解析目标并返回统一图谱状态：`{ ok: true, root, scope, indexed, status, staleFileCount, staleFileCountTruncated, failure, watch, activity? }`（`scope.kind === 'graph'`，含 `graphId`、`legacy`、各根 `coverage` 与 `partial`；未建图时 `indexed: false` 且各根为 `unindexed`，但不泄露路径；单根目标未建统一图谱但存在旧 v4 图时只读回退，`scope.legacy: true`）。`activity` 是该会话真实的工具调用摘要（计数包含 0），显式 root 响应省略它。未知、不可访问或无法解析的会话返回 404（`panel.sessionUnavailable`），会话根数超限返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`） |
| `POST /dsh-plugin-codegraph/api/reindex`，body `{ "root": "<abs path>" }` 或 `{ "sessionId": "<id>" }` | 重建目标对应的统一图谱（1..N 根；旧 v4 图存在时重建会写入统一图谱完成升级），成功返回 `{ ok: true, message, messageKey: "panel.reindexSuccess", messageParams: { files, nodes } }`；失败返回 `{ ok: false, message, messageKey?, messageParams?, diagnostic? }`；`root` 与 `sessionId` 同时给出返回 400（`panel.rootSessionConflict`）；缺少或非法 `root` 返回 400（`panel.invalidRoot`）；会话根数超限返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`）；同一目标已有重建在跑时返回 409（`panel.reindexBusy`，按 graphId 去重）；重建失败返回 500（`panel.reindexFailed`） |

`status` 就是状态 sidecar 的原文（索引器记录了语言时包含可选的语言分布，客户端据此显示语言行，缺失时省略该行；成功构建的可选 `engineDiagnostics`、`fileIssues`、`lastBuild` 也原样透传，本包不为其新增看板卡片）；`failure` 来自同一图谱存储的 `last-error.json`（`{ failedAt, message, source }`）。`watch` 来自 `watch-state.json`，没有监视时为 `null`。`staleFileCount` 通过 `ctx.codegraph.query({ operation: 'status' })` 得到，统计被修改或删除的已索引文件；存储无法回答时它是 `null`，弹层显示 `—`，不会伪造 0。`reason` 区分 `missing`（没有索引）、`legacy`（旧版本建过、没有状态摘要）和 `unreadable`（状态文件无法解析）；旧版宿主没有 `reason` 时，客户端从提示文案里识别前两种。旧版响应没有 `staleFileCount` 时同样按未知显示。这两种兼容都只影响显示，不会改动磁盘。

**重建仍是同步请求。** `POST /reindex` 等待 `ctx.codegraph.index` 完成后返回；同一图谱已有重建时返回 409 `panel.reindexBusy`。没有 202、`jobId`、任务状态或取消路由，面板不轮询后台任务，也不伪造进度或取消能力；界面显示的等待秒数只是客户端真实经过的时间。

`message` 是供旧客户端显示的原有中文文案，保留不变；`messageKey` 是稳定的本地化键（`panel.*`），需要数字时由 `messageParams` 带参数。客户端优先按 key 在当前界面语言中显示，并继续兼容只有 `reason` + 旧 `message` 的旧宿主响应；未知或原始诊断仍作为文本显示。`diagnostic` 单独携带底层错误原文，不参与翻译，也不会被主句覆盖。

`root` 路由解析显式单根目标并按与会话目标相同的规则定位统一图谱存储（统一图谱不存在时才只读回退旧 v4 sidecar）；`sessionId` 路由经宿主 `resolvePanelSession` 解析：优先使用会话已固定的作用域，未固定时对 live 会话实时调用 `resolveSessionScope`；不再把会话 cwd 猜测为单根目标。缺少 `root` 或 `root` 非绝对存在目录时返回 400；未知、不可访问或无法解析的 `sessionId` 返回 404（`panel.sessionUnavailable`）且不携带任何路径；会话根数超限时 `/state` 与 `/reindex` 均返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`）。客户端优先用 `sessionId` 请求，仅在收到 404 且 `messageKey` 缺失或未知（视为旧宿主不支持会话路由）时回退到 `?root=`，并且只在 root 非空时发起回退；当前宿主的所有已知 `messageKey`（包括 `panel.sessionUnavailable`、`panel.invalidRoot`、`panel.sessionTooLarge`、`panel.rootSessionConflict`、`panel.reindexBusy`、`panel.reindexFailed`）以及 404 之外的响应均为终态，不再回退。请求体超过上限或不是合法 JSON 时路由分别返回 400（`panel.bodyTooLarge`、`panel.bodyInvalidJson`）；未知 API 路径返回 404（`panel.unknownEndpoint`）；未预期的失败返回 500（`panel.requestFailed`，底层原文放在不翻译的 `diagnostic`）。请求失败只在弹层或看板里显示错误文本，不抛异常、不白屏。

安装方式与配置见[项目 README](https://github.com/jktantan/dsh-plugin-codegraph#readme)。

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
