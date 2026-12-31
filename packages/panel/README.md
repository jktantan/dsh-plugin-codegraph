# @jktantan/dsh-plugin-codegraph-panel

Browser half of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — the graph status pill in the session composer's statistics row.

本包只在 DSH 客户端里跑，零构建、零 npm 依赖（`react`、`react-dom` 由宿主注入）：`lib/client.js` 通过 `window.__ModuleLoader__.load({ id, factory })` 向 `conversation.composer.dock` 注册一个列表项（id `codegraph`、order 2），位置就在输入框底部 token 与缓存命中率统计所在的那一行。该插槽是 DSH 0.4.0-rc.1 的 `session` scope 插槽，由 `@deepseek-ai/dsh-client-ui-conversation` 提供（`package.json` 的 `dsh.client.inject` 已声明）；宿主会自动给组件传入 `sessionId` 和 `useSessions`，本包据此读取当前会话的 `cwd` 作为工作区，不再有手输路径或 `localStorage`。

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

点击胶囊打开的弹层通过 portal 挂到 `document.body`，显示只读的当前工作区路径（多根会话显示“工作区图谱 · N 个根”、各根的标签/路径/覆盖状态与部分覆盖提示）、索引时间、文件 / 符号 / 边 / 未解析 / 疑似内部缺口 / 跳过生成文件数、待更新文件数、抽取引擎（requested → actual、Rust 抽取数、JS 回退数、回退原因）、语言分布，以及比最近一次索引更新的最近失败原因。没有索引时提供 **建立图谱**，已有索引时提供 **刷新索引**；构建期间按钮禁用并显示 `构建中…`，完成后自动重读状态。再点胶囊、按 Escape 或点弹层以外会关闭弹层。打开弹层与切换工作区都会重读 `/state`，不轮询。

胶囊、弹层、按钮、统计字段、失败来源、回退原因、tooltip 与 ARIA 标签都提供中文和英文两套文案（上表为中文示例）。客户端模块把 `locale` 与 `slots` 一起声明为 Cordis 注入依赖，待两者就绪后通过官方浏览器端 `ctx.locale` 服务注册 `dsh-plugin-codegraph.panel` 字典，并在 slot 注册时声明 `locale`，因此切换 DSH 界面语言会即时重渲胶囊与已打开的弹层。面板要求宿主提供客户端 locale 服务（`engines` 要求 DSH `^0.4.0-rc.1`）；若字典注册失败，面板继续工作并回退英文。面向模型的工具不受这里的面板语言影响。

## 数据

所有数字都来自宿主半侧的 HTTP 路由，本包自己不开服务、不读磁盘：

| 请求 | 作用 |
| --- | --- |
| `GET /dsh-plugin-codegraph/api/state?root=<abs path>` | 显式单根目标的状态查询，规则与会话目标相同：优先读统一图谱存储的状态与失败记录（`<storeDir>/<graphId>/status.json`、`last-error.json`，`$DSH_HOME/codegraph/workspaces` 或 `workspaceStoreDir`），该目标的统一图谱不存在时才只读回退到旧的 v4 sidecar（`<root>/.codegraph/status.json`，旧布局为 `<root>/.structgraph/status.json`）。成功返回 `{ ok: true, root, status, staleFileCount, staleFileCountTruncated, failure }`；错误返回 `{ ok: false, root?, message, reason?, failure?, messageKey?, messageParams?, diagnostic? }` |
| `GET /dsh-plugin-codegraph/api/state?sessionId=<id>` | 按当前会话解析目标并返回统一图谱状态 `{ ok: true, scope, indexed, status, failure, watch }`（`scope.kind === 'graph'`，含 `graphId`、`legacy`、各根 `coverage` 与 `partial`；未建图时 `indexed: false` 且各根为 `unindexed`，但不泄露路径；单根目标未建统一图谱但存在旧 v4 图时只读回退，`scope.legacy: true`）。未知、不可访问或无法解析的会话返回 404（`panel.sessionUnavailable`），会话根数超限返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`） |
| `POST /dsh-plugin-codegraph/api/reindex`，body `{ "root": "<abs path>" }` 或 `{ "sessionId": "<id>" }` | 重建目标对应的统一图谱（1..N 根；旧 v4 图存在时重建会写入统一图谱完成升级），成功返回 `{ ok: true, message, messageKey: "panel.reindexSuccess", messageParams: { files, nodes } }`；失败返回 `{ ok: false, message, messageKey?, messageParams?, diagnostic? }`；`root` 与 `sessionId` 同时给出返回 400（`panel.rootSessionConflict`）；会话根数超限返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`）；同一目标已有重建在跑时返回 409（按 graphId 去重） |

`status` 就是状态 sidecar 的原文；`failure` 来自同一图谱存储的 `last-error.json`（`{ failedAt, message, source }`）。`staleFileCount` 通过 `ctx.codegraph.query({ operation: 'status' })` 得到，统计被修改或删除的已索引文件；存储无法回答时它是 `null`，弹层显示 `—`，不会伪造 0。`reason` 区分 `missing`（没有索引）、`legacy`（旧版本建过、没有状态摘要）和 `unreadable`（状态文件无法解析）；旧版宿主没有 `reason` 时，客户端从提示文案里识别前两种。旧版响应没有 `staleFileCount` 时同样按未知显示。这两种兼容都只影响显示，不会改动磁盘。

`message` 是供旧客户端显示的原有中文文案，保留不变；`messageKey` 是稳定的本地化键（`panel.*`），需要数字时由 `messageParams` 带参数。客户端优先按 key 在当前界面语言中显示，并继续兼容只有 `reason` + 旧 `message` 的旧宿主响应；未知或原始诊断仍作为文本显示。`diagnostic` 单独携带底层错误原文，不参与翻译，也不会被主句覆盖。

`root` 路由解析显式单根目标并按与会话目标相同的规则定位统一图谱存储（统一图谱不存在时才只读回退旧 v4 sidecar）；`sessionId` 路由经宿主 `resolvePanelSession` 解析：优先使用会话已固定的作用域，未固定时对 live 会话实时调用 `resolveSessionScope`；不再把会话 cwd 猜测为单根目标。缺少 `root` 或 `root` 非绝对存在目录时返回 400；未知、不可访问或无法解析的 `sessionId` 返回 404（`panel.sessionUnavailable`）且不携带任何路径；会话根数超限时 `/state` 与 `/reindex` 均返回 400（`panel.sessionTooLarge`，`messageParams.maxWorkspaceRoots`）。客户端优先用 `sessionId` 请求，仅在收到 404 且 `messageKey` 缺失或未知（视为旧宿主不支持会话路由）时回退到 `?root=`，并且只在 root 非空时发起回退；当前宿主的所有已知 `messageKey`（包括 `panel.sessionUnavailable`、`panel.invalidRoot`、`panel.sessionTooLarge`、`panel.rootSessionConflict`）以及 404 之外的响应均为终态，不再回退。请求失败只在弹层里显示错误文本，不抛异常、不白屏。

安装方式与配置见[项目 README](https://github.com/jktantan/dsh-plugin-codegraph#readme)。

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
