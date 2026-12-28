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

点击胶囊打开的弹层通过 portal 挂到 `document.body`，显示只读的当前工作区路径、索引时间、文件 / 符号 / 边 / 未解析 / 疑似内部缺口 / 跳过生成文件数、待更新文件数、抽取引擎（requested → actual、Rust 抽取数、JS 回退数、回退原因）、语言分布，以及比最近一次索引更新的最近失败原因。没有索引时提供 **建立图谱**，已有索引时提供 **刷新索引**；构建期间按钮禁用并显示 `构建中…`，完成后自动重读状态。再点胶囊、按 Escape 或点弹层以外会关闭弹层。打开弹层与切换工作区都会重读 `/state`，不轮询。

胶囊、弹层、按钮、统计字段、失败来源、回退原因、tooltip 与 ARIA 标签都提供中文和英文两套文案（上表为中文示例）。客户端模块把 `locale` 与 `slots` 一起声明为 Cordis 注入依赖，待两者就绪后通过官方浏览器端 `ctx.locale` 服务注册 `dsh-plugin-codegraph.panel` 字典，并在 slot 注册时声明 `locale`，因此切换 DSH 界面语言会即时重渲胶囊与已打开的弹层。面板要求宿主提供客户端 locale 服务（`engines` 要求 DSH `^0.4.0-rc.1`）；若字典注册失败，面板继续工作并回退英文。面向模型的工具不受这里的面板语言影响。

## 数据

所有数字都来自宿主半侧的 HTTP 路由，本包自己不开服务、不读磁盘：

| 请求 | 作用 |
| --- | --- |
| `GET /dsh-plugin-codegraph/api/state?root=<abs path>` | 读当前布局的状态文件（`<root>/.codegraph/status.json`，旧布局工作区为 `<root>/.structgraph/status.json`）。成功返回 `{ ok: true, root, status, staleFileCount, staleFileCountTruncated, failure }`；错误返回 `{ ok: false, root?, message, reason?, failure?, messageKey?, messageParams?, diagnostic? }` |
| `POST /dsh-plugin-codegraph/api/reindex`，body `{ "root": "<abs path>" }` | 重建该工作区的图，成功返回 `{ ok: true, message, messageKey: "panel.reindexSuccess", messageParams: { files, nodes } }`；失败返回 `{ ok: false, message, messageKey?, messageParams?, diagnostic? }`；同根已有重建在跑时返回 409 |

`status` 就是状态 sidecar 的原文；`failure` 来自同一布局的 `last-error.json`（`{ failedAt, message, source }`）。`staleFileCount` 通过 `ctx.codegraph.query({ operation: 'status' })` 得到，统计被修改或删除的已索引文件；存储无法回答时它是 `null`，弹层显示 `—`，不会伪造 0。`reason` 区分 `missing`（没有索引）、`legacy`（旧版本建过、没有状态摘要）和 `unreadable`（状态文件无法解析）；旧版宿主没有 `reason` 时，客户端从提示文案里识别前两种。旧版响应没有 `staleFileCount` 时同样按未知显示。这两种兼容都只影响显示，不会改动磁盘。

`message` 是供旧客户端显示的原有中文文案，保留不变；`messageKey` 是稳定的本地化键（`panel.*`），需要数字时由 `messageParams` 带参数。客户端优先按 key 在当前界面语言中显示，并继续兼容只有 `reason` + 旧 `message` 的旧宿主响应；未知或原始诊断仍作为文本显示。`diagnostic` 单独携带底层错误原文，不参与翻译，也不会被主句覆盖。

路由只读当前布局里由 `graphPaths(root)` 选中的状态文件与失败记录，不开放任意文件访问；缺少 `root` 或 `root` 非绝对存在目录时返回 400。请求失败只在弹层里显示错误文本，不抛异常、不白屏。

安装方式与配置见[项目 README](https://github.com/jktantan/dsh-plugin-codegraph#readme)。

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
