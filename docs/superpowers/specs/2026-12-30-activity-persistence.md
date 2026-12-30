# Codegraph 会话调用记录持久化与清理设计

日期：2026-12-30。状态：设计稿，未实现。范围：packages/tool 的 activity 记录；不改变图谱存储和 panel 展示字段。

## 1. 目标与非目标

目标：
- codegraph / codegraph_index 的调用摘要按会话 ID 落到 DSH 自己的存储目录，宿主进程重启后同一会话仍能读到历史计数和最近调用。
- 会话被删除、或重启前后已不存在时，对应调用记录文件被删除；不能因为关闭/卸载/切换会话而误删。
- 持久化和清理都不得影响工具结果、错误传播或 panel 响应。

非目标：
- 不保存完整查询/结果内容；只保存现有 ToolCallRecord 字段（可再加截断后的 error）。
- 不做跨进程合并/锁；假定同一会话同一时刻只有一个 DSH 宿主写入（原子替换仍保证不出现半截文件）。
- 不把 activity 暴露给未知会话：panel 仍先过 resolvePanelSession。
- 不修改 DSH 或第三方删除插件。

## 2. 现状与宿主事实（证据）

- packages/tool/src/activity.ts：createToolActivityTracker(now?) 是纯内存 Map；track 在执行开始时累计计数并放入 ok:null 记录，结束后填 ok/duration/error；summary 同步返回；MAX_RECENT_CALLS=30，MAX_TRACKED_SESSIONS=200，按 Map 插入序淘汰最早会话。
- packages/tool/src/index.ts:590 创建 tracker；两个工具的 execute 包在 activity.track(...) 里；:661 registerPanelRoutes(ctx, resolved, activity)。agent/created 等生命周期监听用 ctx.effect 绑定插件寿命。
- packages/tool/src/panel.ts:307 起 GET /state?sessionId= 先 resolvePanelSession(ctx, id)，未知/非法返回 404 sessionUnavailable；成功后 :313 同步调用 activity.summary(sessionId)。显式 ?root= 不返回 activity。resolvePanelSession 先 trim，拒绝空串、含 NUL、长度 >512，再接受 codegraph 固定 scope、agents.get(id) 或 session scope 能解析的会话。
- packages/service/src/workspace.ts 的 resolveWorkspaceStoreDir(env,{platform?,homeDir?}) 是 DSH_HOME 解析先例：DSH_HOME.trim() 非空直接用（它已经是 .dsh 根，不再追加 .dsh），否则 join(HOME/USERPROFILE/homedir(), '.dsh')；图谱目录是 <DSH_HOME>/codegraph/workspaces。
- packages/tool/src/version-check.ts:496 的 defaultStateFile 也把插件自有状态放在 DSH_HOME/codegraph-* 下，并说明为何可有意使用 node:fs：位置在每个工作区之外，不能被某会话的工作区文件沙箱决定。activity 文件同理（位于 <DSH_HOME>/codegraph/activity）。
- DSH 真实布局（本机观测）：<DSH_HOME>/sessions/<encoded-workspace>/<sessionId>/session.jsonl.zstd；session id 可能是裸 uuid，也可能带 session- 前缀；命名会话存在（如 bili-whale）。第三方 dsh-delete-session@0.5.7 的 src/index.js 同时删除两种拼写并比较 bareSessionId()（剥掉一层 session-）。
- 会话生命周期类型（node_modules/@deepseek-ai/dsh-session、dsh-session-store、dsh-agent）：只有 session/created、session/disposed、agent/created、agent/disposed 等；session/disposed 在会话离开内存 store（含发布回滚）时触发，agent/disposed 只表示 agent 离开注册表，二者都不是持久删除证明。外部删除插件先 flush+detach，再删盘；没有向 codegraph 发出的删除事件。host/session-removed 只是 detach 后的客户端列表更新，也不是删除证明。
- 可用的宿主读取 API（第三方删除插件实际调用，需按可选服务处理）：ctx.get('sessionQuery').listSessions() 返回记录数组，header.id 是会话 id，合并 live 与已持久化；ctx.get('sessionPersistence').list({}) 返回快照数组（header.id），stat(id) 在删除后为 undefined；ctx.get('sessions').get(id) 与 ctx.get('agents').get(id) 反映内存中会话；ctx.get('workspaceRegistry').list() 的条目带 sessionIds。仓库 node_modules 没有这些服务的类型声明，所以只能结构化探测，不能静态 import 未安装模块。

## 3. 存储位置与文件命名

目录：<DSH_HOME>/codegraph/activity/。与图谱目录 <DSH_HOME>/codegraph/workspaces/ 并列，由 DSH 根决定，不受 Codegraph 服务的 workspaceStoreDir（仅图谱）覆盖。

在 packages/service/src/workspace.ts 增加 resolveActivityStoreDir(env, options)（可与 resolveWorkspaceStoreDir 共用 4 行 DSH 根解析，保持现有行为不变）。测试和调用方可以给 store 工厂显式传 directory，不依赖进程环境。

会话 ID 规范化（canonicalActivitySessionId）：
- 非 string、空串或 trim 后为空、长度 >512、包含 C0 控制字符（U+0000..U+001F）或 DEL（U+007F）→ 无效，不记录、不读不写。
- 只剥掉一层前缀 session-（余下非空时）；因此 abc 与 session-abc 指向同一份内存状态和同一个文件，与宿主删除逻辑的 bareSessionId 对齐。
- 其余字符原样保留，不 trim、不转小写。

文件名：s-<sha256(hex)>.json，其中 sha256 的输入是 UTF-8 的 codegraph-activity-v1 + NUL + canonical id。
- 绝不把原始 session id 拼进路径。哈希后固定为 64 位小写十六进制，不含分隔符、点、空格、保留设备名，避免 Windows 大小写不敏感、CON/NUL、尾点、长度上限（/255）和路径穿越；ID 是否带中文、冒号、斜杠都不影响安全。
- 文件内保存 sessionId（规范形）。加载时同时校验 version、sessionId 与请求 id 一致、文件名哈希与 id 一致，防止文件被挪动/伪造后误读。
- 常量放在 activity-store 模块内并导出供测试。

## 4. 文件格式、边界与截断

~~~ts
interface PersistedActivityV1 {
  version: 1
  sessionId: string          // canonical
  updatedAt: number
  nextId: number             // 下一个可用记录 id，跨重启不重用
  totalCalls: number
  queryCalls: number
  indexCalls: number
  failedCalls: number
  lastCallAt: number | null
  lastTool: 'codegraph' | 'codegraph_index' | null
  lastOperation: string | null
  calls: ToolCallRecord[]    // 已结算记录，最新在前，最多 30 条；不含 ok:null
}
~~~

写入边界（常量导出，便于测试）：
- MAX_ACTIVITY_FILE_BYTES = 65536（64 KiB）。正常上限约 25 KiB：30 条 * 每条约 500-700 字节。
- MAX_RECENT_CALLS = 30（复用现有值）；持久化时 calls 由新到旧保留前 30 条，计数不因截断回退。
- 字段裁剪（在生成快照时做，避免一条异常长 subject 撑爆文件）：subject 最多 200 字符；error 最多 300 字符（现有 failureText 已裁到 300）；operation 最多 64；status 最多 64；其余是数字/布尔/枚举。超长 subject 在末尾加 ...。
- 文件 JSON 紧凑序列化（无缩进）+ 换行；若仍超过 64 KiB（例如异常 nextId/计数），从 calls 尾部的旧记录开始丢，直到装得下；元数据与计数始终保留。
- 计数器增量用饱和到 Number.MAX_SAFE_INTEGER，不改现有小数值行为。
- 只持久化已结算调用：track 执行中状态只在内存展示（inFlightCalls），完成或失败后才写文件。宿主崩溃只会丢掉当时仍在进行的那一条，不会在重启后留下永久 ok:null。

加载校验（任一不满足即视为无历史，返回 undefined，不抛错、不删除文件）：
- lstat 必须是普通文件（跳过符号链接/目录）；大小 >64 KiB 直接拒绝，不读进内存。
- JSON.parse 成功；version === 1；sessionId 是合法规范 id 且与请求/文件名哈希相符。
- 计数为非负安全整数；nextId >=1；calls 长度 <=30；每条记录 id 为正安全整数且互不相同，tool 是两种枚举之一，operation 非空且 <=64，subject/error 为可选 string 且长度不超界，startedAt 为有限整数，durationMs 为 >=0 有限数或 null，ok 必须是 boolean（null 视为损坏），background 为 boolean，status 可选 string 且 <=64。
- 汇总一致性：queryCalls + indexCalls === totalCalls；totalCalls >= calls.length；failedCalls <= totalCalls。不满足就当损坏，避免面板展示自相矛盾的数字。
- 载入后 nextId = max(文件 nextId, max(calls.id)+1, 1)，内存 inFlightCalls 从空开始。
- 损坏文件由下一次成功保存原子覆盖；清理器不会仅凭损坏文件删除它（无法可靠归属会话）。

## 5. 原子写入、并发与读取策略

写（异步、每会话串行）：
1. tracker 维护 per-canonical-session 的 Promise 链；每次已结算快照入队，等待本次写入完成（错误在存储层吞掉）后才返回/抛出工具原结果。不同会话互不阻塞。
2. mkdir(directory, {recursive:true, mode:0o700})。
3. 临时文件同目录，形如 .s-<hash>.<pid>.<seq>.tmp；open(tmp, 'wx', 0o600) 独占创建，写 UTF-8，handle.sync()（失败可忽略），close。
4. rename(tmp, target) 原子替换；Windows 上对 EPERM/EACCES/EBUSY 做最多 2 次短暂退避重试。绝不用“先 truncate 目标再写”或“先 unlink 目标再 rename”的伪原子路径；失败就保留旧文件。
5. 任意失败：尽力 close/unlink 临时文件，调用错误钩子（默认限频 console.warn，仅错误码/消息，不含查询内容与路径细节），保存 Promise 正常 resolve；内存状态不回滚。
6. POSIX 上可在 rename 后 best-effort fsync 目录；Windows 忽略该步错误。
说明：读方永远看到旧文件或新文件的完整内容；同进程并发 track 由队列定序，后结算的快照包含前面所有已结算记录，最终文件是最后入队的完整快照。

读（同步、有界、懒加载）：
- 现有 ToolActivityTracker.summary 是同步 API，panel 和现有测试依赖它。保留同步：track 首次遇到某 session、或 summary 首次查询且内存没有该 session 时，从磁盘同步读取一个 <=64 KiB 的固定路径普通文件（readFileSync/lstatSync 或 open+fstat+有界读），解析后放入内存缓存。
- summary 对不存在/损坏文件不写缓存、返回零对象；成功载入才进入 Map。重复切回旧会话不会反复读，除非被 200 会话上限淘汰。
- 不同进程不做锁：原子 rename 防止撕裂；同一会话的多进程同时写是最后写者胜（文档化为限制）。

## 6. Tracker 集成

~~~ts
interface ActivityStore {
  load(sessionId: string): PersistedActivityV1 | undefined   // canonical id; 同步；永不 throw
  save(sessionId: string, snapshot: PersistedActivityV1): Promise<void> // 永不 reject
  remove(sessionId: string): Promise<boolean>               // true=删了文件；失败 false
  list(): Promise<ActivityFileEntry[]>                       // 已解析有效文件，损坏项跳过
}
interface ToolActivityTrackerOptions {
  now?: () => number
  store?: ActivityStore
}
createToolActivityTracker(nowOrOptions?: (() => number) | ToolActivityTrackerOptions)
~~~
- 保持现有 createToolActivityTracker(() => now) 调用兼容；无 store 时行为与今天完全一致（纯内存、不碰文件系统），activity.spec.ts 的精确断言不变。
- Map 的 key 改为 canonical id；track 和 summary 入口统一规范化。无效 id 直接执行 work 并让 summary 返回现有零对象。
- track：取/加载状态 → 分配 id、计入 total/query/index、更新 last*、unshift ok:null 记录 → 执行 work → 成功时按 outcome(value) 填 background/status 并把 ok 设 true、durationMs 为 now()-startedAt；抛错时 ok=false、error=failureText(err)、failedCalls++ → 构造只含已结算记录的 PersistedActivityV1 → 入队并 await 保存 → 返回原值或原样重抛。
- 新会话在内存不存在时：先尝试 store.load(canonical)；有历史则继续其计数、nextId、calls，再叠加本次调用；无历史则从空状态开始。这样 summary 之后读取和第一次 track 后读取都一致。
- 保存的 snapshot 只包含 ok 非 null 的 calls（最新在前最多 30）；如果同会话还有别的在途调用，不影响已结算调用落盘；在途调用结算时再保存一次。
- 淘汰：Map 超过 MAX_TRACKED_SESSIONS=200 时按插入序淘汰，但不淘汰有在途调用的会话；被淘汰会话的磁盘文件保留，下次 summary 可重新懒加载。纯内存模式仍维持现有 s0 被淘汰后 summary 为零的测试语义。
- 新增 tracker.forget(sessionId)（内部/供清理器）：在无在途调用时删除内存条目，防止已删会话的记录经由旧缓存被后续同 id 会话复活；存在在途调用时跳过。
- 重启恢复：新进程没有内存状态，panel 对仍存在且已被宿主解析到的会话调用 summary(id)，同步加载文件得到历史计数、最近 30 条和连续 nextId。加载不依赖任何启动时的全量扫描。

## 7. 如何判定会话仍存在

核心原则：只有“被权威来源证明不存在”才删；任何来源显示存在、或来源出错/缺失无法证明，都保留。存在性检查发生在清理时，不缓存在记录里。

canonical 比较：所有来源取到的 id 都做 bare 规范化（剥一层 session-）；对候选 id 的两种拼写分别查 live 服务。

证据收集（每个候选文件对应一个 id）：
1. 活跃见证：ctx.get('sessions').get(bare|prefixed) 或 ctx.get('agents').get(...) 命中 → present。即使列举 API 落后也保留。tracker 中存在该 id 的未结算调用 → 视为受保护，不删。
2. 权威列举来源（每个都用 try/catch，只认数组；记录取 .header.id，非字符串项忽略；调用抛错、返回非数组视为该来源失效）：
   - sessionQuery.listSessions()
   - sessionPersistence.list({})
   成功返回即 proofSourceOk=true（空数组也是有效的“无会话”结果）；任一可用来源失败 → proofSourceFailed=true。
3. 辅助非权威见证（只能证明存在，不能单独证明不存在）：workspaceRegistry.list() 的 sessionIds；sessions.list() 的 id；sessionPersistence.stat(id) 返回非 undefined 时。
4. 文件系统兜底/附加见证：扫描 <DSH_HOME>/sessions 目录（不存在则跳过）。布局为 <encoded-workspace>/<sessionId>/，同时接受一级目录名和二级目录名等于 bare 或 prefixed；只做 readdir，不读日志内容、不跟随符号链接。扫描成功（目录存在且可读，即使为空）→ fsProofOk=true，并把目录名加入见证集合。目录不存在/不可读 → 不提供存在性证明。

判定函数 classify(id)：
- 若任何见证集合（活跃、权威列举结果、辅助集合、文件系统目录）含 bare(id) → present。
- 否则若 (proofSourceOk || fsProofOk) 且 !proofSourceFailed → absent（权威来源成功且没有矛盾的存在见证）。
- 否则 → unknown（例如所有 API 缺失/抛错且 sessions 根不可解析）。unknown 一律不删，等下一轮。

要点：
- 从未见过的会话（未知 id）：只要能由上述权威来源证明不存在就删；面板对未知 id 仍由 resolvePanelSession 返回 404，不因清理逻辑而可读。
- 备用 API 全缺的旧宿主或测试：仅当本地 sessions 根存在且可读时用文件系统证明；根缺失/布局变化则 fail-safe 不删。
- 仅单来源成功时即可作为证明；若担心某来源语义（如只列可查询会话），文件系统目录/活跃见证会在目录仍存在时保底。不会因为 archived 状态删除：archived 不是删除，只要日志目录或任一列表仍含该会话就保留。
- 子会话/分叉会话各自有独立 id 与文件：按各自存在性独立删除；父会话被删后其已不存在的子会话自然被清；仍存在的 fork 不动。

## 8. 清理执行与触发点

新模块 packages/tool/src/activity-cleanup.ts，核心是可单独调用的 reconcileActivityFiles(ctx, store, options) 并返回报告 { scanned, removed, kept, skipped, failed }，定时器只是调用它。

单轮清理步骤：
1. 防重入：同一时刻只跑一轮；进行中再次触发只置 pending，结束后补跑一次。
2. 先收集本轮见证快照（第 7 节）。
3. store.list()：只枚举目录内匹配 ^s-[0-9a-f]{64}\.json$ 的普通文件（lstat，不跟随符号链接），读取并校验，得到 sessionId。无活动目录/ENOENT 视为空。损坏、哈希不符、非本模块命名的文件一律跳过不删；从不递归删除目录。
4. 对每个有效条目：skip 若 tracker 有在途调用；classify 非 absent 则保留；对拟删 id 立即重查 sessions.get/agents.get 两种拼写，若命中则保留。
5. store.remove(sessionId) 只 unlink 计算出的固定路径；ENOENT 忽略；失败（EBUSY/EPERM 等）记日志继续其它条目，下轮重试。删除成功后调用 tracker.forget(id)，避免内存旧状态复活。
6. 顺带清理本模块遗留临时文件：仅匹配 .s-<64hex>.<pid>.<seq>.tmp 且 mtime 超过 24h 的普通文件；其它文件不碰。
7. 整轮用 try/catch 包裹，异常不外溢到宿主事件循环；定时器回调 void reconcile().catch(...)。

触发点（全部在 activityPersistence 开启时）：
- 插件 apply 进程内启动：ctx.effect(() => startActivityCleanup(...))，返回 disposer 清理定时器和监听。启动后 setTimeout(...,0) 做一次（异步、不阻塞 apply），此后 setInterval 每 5 分钟一次；两个 timer 都 unref()，不阻止进程退出。启动首轮在服务尚未就绪时可能走文件系统兜底或 unknown；定时器随后重试。
- 生命周期提示（不是删除依据）：ctx.on('session/disposed', schedule)（可加 agent/disposed）。收到后 delay 约 1.5 秒跑一轮，并约 10 秒后再补一轮；即使事件缺失或触发时磁盘还没删完，周期轮询最终也会清理。
- 不监听也不把 session/disposed、agent/disposed、host/session-removed 当作删除事实；插件卸载/宿主关闭只 stop 定时器，不删记录。
- 可按需在 panel 成功处理 /state?sessionId= 时限频 kick 一次（例如最多每 30 秒），非必需；未解析会话的 404 路径不读也不删记录（删除交给带权威证明的 sweep）。
- 测试/运维可直接 await reconcileActivityFiles(...)，不启动定时器。

## 9. 配置与接线

- packages/tool/src/index.ts 的 Config 增加 activityPersistence?: boolean，默认 true（与 updateCheck、structureHint 同风格）。false 时 tracker 纯内存、不创建目录、不启动清理；这是为了让现有大量挂载真实 ToolCodegraph 的测试显式 opt-out，避免测试写用户真实 DSH_HOME。
- apply 中：
~~~ts
const activity = resolved.activityPersistence
  ? createToolActivityTracker({ store: createFileActivityStore({ directory: resolveActivityStoreDir(process.env) }) })
  : createToolActivityTracker()
~~~
  开启时再 ctx.effect(() => startActivityCleanup(ctx, store, activity))。registerPanelRoutes 仍只拿 activity；panel 无需改协议，summary 内部懒加载即可。
- 测试隔离：tool-codegraph.spec.ts 的默认 mount、config.spec.ts 等挂载真实插件的套件在默认 config 里设 activityPersistence:false；panel-activity 及新增持久化测试设置临时 DSH_HOME（base 目录，afterEach 恢复）或向 createFileActivityStore 传临时 directory。不要在未隔离的测试里创建/清理真实 $DSH_HOME/codegraph/activity。
- 导出新增的 store/cleanup 工厂与常量，供测试直接调用；公开类型补充 ActivityStore/PersistedActivityV1。

## 10. 错误降级矩阵

| 场景 | 行为 |
| --- | --- |
| 目录不可建/文件不可写/rename 失败 | 工具结果与错误不变；内存 summary 正常；限频 warn；旧文件保留 |
| 文件不存在 | 零状态；无警告 |
| 文件损坏/超大/非普通文件/哈希不符 | 当无历史（undefined），不抛错、不自动删；下次成功保存覆盖该路径 |
| 读取文件 EACCES/EIO | 当无历史并限频 warn；工具与 panel 继续 |
| 宿主崩溃时有在途调用 | 不落盘该条；已结算记录保留；重启 inFlightCalls=0 |
| 清理时 API 抛错/超时 | 该来源失效；不能证明不存在则全部保留，下轮重试 |
| 清理时 API 与文件系统都不可用 | unknown，不删任何文件 |
| unlink 失败 | 继续其它文件，记录失败数，下轮重试 |
| 插件卸载/重启 | stop timer/listeners；文件保留；重启后重新加载 |
| 同一 id 不同拼写 | 统一为同一 canonical 文件与内存状态 |
| 超长/危险会话 id | 无效则拒绝；有效则哈希成固定文件名，永不把原串拼路径 |

## 11. 测试清单（新增/调整）

1. activity-store.spec.ts
- resolveActivityStoreDir：DSH_HOME 原样作为 .dsh 根、不二次追加；DSH_HOME 空白/未设回退 home/.dsh；路径在 <base>/codegraph/activity；显式 directory 优先。
- canonical/哈希/路径：非法 id（空、空白、>512、NUL/控制字符）拒绝；包含 ../、/、\、:、CON、超长 512、Unicode 的合法 id 都生成同目录 s-<64hex>.json；session-abc 与 abc 命中同一文件；文件内 sessionId 为 bare。
- 保存/加载 round trip：计数、last*、30 条截断、最新在前、error 300、subject 截断、nextId 保留；文件 <=64KiB 且无 .tmp 残留。
- 原子性/失败：已有文件在写失败时保持完整；模拟 rename/open 失败不抛给调用方、旧内容可读；并发同会话多次保存串行，最终文件是包含全部已结算记录的有效 JSON（可注入 fs 失败或直接并发 track）。
- 损坏/边界加载：截断 JSON、错 version、错 sessionId、哈希不符、超大文件、ok:null、计数不一致、非普通文件（symlink/目录）均返回 undefined、无异常、不删除。
- 不落盘在途：track 挂起期间文件不存在或只含之前已结算记录；完成后才写入 ok:true；失败调用写入 ok:false/error 且原错误照抛。
2. activity.spec.ts（扩展，保留原用例）
- 重启恢复：tracker A 记录成功/失败调用 → 新 tracker B（同 directory）summary(id) 得到相同计数、calls、last*，inFlightCalls=0；下一次 track 分配 id 大于历史最大 id。
- 会话上限与持久化：超过 200 个内存会话仍限制内存，但磁盘保留；被淘汰会话 summary 能重新加载（使用 store 时）。
- 纯内存默认：无 store 时既有精确断言不变，不产生任何文件。
- store.save 抛错/拒绝或 load 抛错时，track 的返回值/抛错与 summary 仍正常（降级）。
3. activity-cleanup.spec.ts
- 注入假 ctx 服务（普通对象 + get 即可，无需真实 Cordis）：sessionQuery 列出 keep，activity 目录有 keep、gone、损坏文件、外来文件、symlink；reconcile 后只删除 gone 对应普通文件，报告 removed=1，其它原样。
- 变体拼写：文件存 bare、列表给 session-<id>，以及反向，均保留。
- fallback：无 sessionQuery 时用 sessionPersistence.list；list 抛错且另一个来源成功仍按保守规则（任一权威来源失败→unknown）；全部失败/缺失且无 sessions 根 → 不删。
- 文件系统兜底：无任何服务，临时 DSH_HOME/sessions/<ws>/<id>/ 存在 → 有目录的保留、无目录的删除；sessions 根缺失/不可读 → 不删。
- 活跃保护：id 在 sessions.get/agents.get 中，或 tracker 有在途调用，即使列表未含也不删；删除成功后 tracker.forget 生效（重新 track 不继承旧历史）。
- 重启前已删会话：先写记录，再构造空列表/无目录的新一轮，reconcile 删除文件；再 summary 为零。
- 失败继续：unlink 一个失败不影响其它删除，失败计数上报，下一轮重试；过期临时文件清理只清 24h+ 的自家 .tmp。
- 生命周期：用 fake timers 验证 startActivityCleanup 启动首轮、周期、session/disposed 防抖/补跑；disposer 后无 timer/listener；卸载不删文件。
4. panel-activity.spec.ts（调整并扩展）
- setup 前把 process.env.DSH_HOME 指到临时 base（afterEach 恢复）；保留现有 before=zero、调用后计数、?root= 无 activity 断言。
- 新增：调用 codegraph 与 codegraph_index（含一个失败调用）后，临时目录出现该会话文件；dispose 第一个 Context 后在同一 DSH_HOME 建第二个 Context、注册同一 fake session/agent，GET /state?sessionId= 得到与重启前一致的历史计数和 calls（inFlightCalls=0）；再调用工具后计数继续累加且 id 不重复。
- 可选：注册 fake sessionQuery，让会话从列表和 live 移除后触发 reconcile，文件被删，再请求得到 404 sessionUnavailable。
5. 回归与静态检查
- pnpm vitest run packages/tool/tests/activity.spec.ts packages/tool/tests/panel-activity.spec.ts packages/tool/tests/tool-codegraph.spec.ts packages/tool/tests/config.spec.ts 以及新增 activity-store/activity-cleanup 用例。
- pnpm run typecheck（tsc -b 严格，含 noUnusedLocals/noUnusedParameters）；对改动 TS 文件跑 lsp_diagnostics。

## 12. 实施文件清单（建议）

- packages/service/src/workspace.ts：新增 resolveActivityStoreDir（复用 DSH 根解析）；packages/service/tests/workspace.spec.ts 加解析测试。
- packages/tool/src/activity.ts：规范化 id、可选 ActivityStore、懒加载、结算后保存、连续 nextId、forget、受保护淘汰。
- packages/tool/src/activity-store.ts（新）：schema/校验/裁剪/哈希路径/原子文件读写/list/remove 与 createFileActivityStore。
- packages/tool/src/activity-cleanup.ts（新）：存在性见证与 classify、reconcileActivityFiles、startActivityCleanup。
- packages/tool/src/index.ts：Config.activityPersistence、创建 store、启动清理、导出新 API。
- packages/tool/src/panel.ts：无需功能性修改（summary 自动加载历史仍由 resolvePanelSession 守门）。
- 测试：新增 activity-store.spec.ts、activity-cleanup.spec.ts，扩展 activity.spec.ts、panel-activity.spec.ts，调整 tool-codegraph/config 测试的默认配置与 env 隔离。

## 13. 已知限制

- 无跨进程写合并；同一 DSH_HOME 被多个宿主同时用于同一会话时最后写者胜（单宿主是 DSH 会话模型）。
- 崩溃/强杀时正在执行的调用不落盘，只丢失该条；已结算调用因 track await save 而具备落盘顺序。
- 若未来 DSH 改变会话存储布局且不提供 sessionQuery/sessionPersistence，文件系统兜底可能因 sessions 根缺失而永远保留记录（安全但不清理）；届时只需实现新的存在性见证适配器。
- 清理依赖外部删除流程真正移除会话后下一次 reconcile（事件提示约 1.5s/10s，最长周期 5 分钟）；不存在原子级删除回调。
