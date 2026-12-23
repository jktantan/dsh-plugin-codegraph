# @jktantan/dsh-plugin-structgraph

[English](README.md) | 中文

[![dshfind](https://dshfind.com/api/badge/jktantan/dsh-plugin-structgraph?lang=zh)](https://dshfind.com/zh/plugins/jktantan/dsh-plugin-structgraph?ref=badge)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)(`dsh`)加上结构化代码检索能力。

装上之后,agent 多出两个工具:`structgraph` 和 `structgraph_index`。它能直接问"这个函数在哪定义的""谁调用了它""改了它会影响哪些地方""从 A 怎么走到 B",答案来自预先建好的符号索引,检索方法上比grep更快 消耗更小。

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-structgraph
```

## 界面语言

DSH 插件管理中的元包标题、描述和详情页、五个组件行的标题与描述，以及会话底部的图谱状态胶囊与弹层，都通过 DSH 官方的 locale 元数据和客户端 locale 服务支持中文与英文。面板将客户端 locale 服务声明为必需依赖，跟随当前界面语言并即时重渲；仅在字典注册失败时继续以英文显示。面向模型的接口不随界面语言变化：`structgraph` 和 `structgraph_index` 的工具名、参数、结果与指导保持英文。`/structgraph` 命令的反馈目前仍为中文。

## 解决什么问题

Agent 改代码之前,总要先搞清楚代码之间的关系。但它手上的工具在这件事上都不好使:

- **grep** 会把注释、字符串、同名变量全都算作匹配,而且"谁调用了这个函数"这种问题它根本回答不了。
- **LSP** 答得准,代价是每种语言都要起一个服务端、等索引预热,而且只接受光标位置,不接受函数名。

structgraph查一次就能全部答上来。本插件把两半都带齐了:一半负责查(存储),一半负责建(索引器),所以拿到一个全新仓库也不用装别的东西。

## Agent 能用什么

两个工具,分开是有原因的。

### `structgraph` —— 十种只读查询

| 操作 | 回答什么 | 必填参数 |
|---|---|---|
| `search` | 这个符号在哪定义的? | `query` |
| `node` | 某个符号,连同调用它的和它调用的 | `symbol` |
| `callers` | 谁调用了它? | `symbol` |
| `callees` | 它调用了谁? | `symbol` |
| `impact` | 改了它会影响到哪些地方? | `symbol` |
| `trace` | 从 A 是怎么走到 B 的? | `from`、`to` |
| `files` | 某个目录或 glob 下索引了哪些文件? | — |
| `status` | 索引多大、什么时候建的? | — |
| `explore` | 一组相关的定义,连源码一起给 | `query` |
| `context` | 跟某个任务有关的所有东西 | `task` |

工具还会把自己的状态写进系统提示词。每一次装配提示词都带一行当前工作区的索引状态——多少文件、多少声明、多少关系、建于何时、跳过了多少生成产物；没有索引时则直接说必须先跑 `structgraph_index`。这一行的 `text` 是函数，由宿主每次请求重新求值，所以模型不用先调一次 `status` 才知道这些。

**重复建索引只解析变过的文件。** 每次成功的索引都会把每个文件的抽取结果留在 `.structgraph/cache/` 下(已有旧布局工作区则是 `.codegraph/cache/`);下一次索引——再跑一次 `structgraph_index`,或者 watch 在改了一行之后触发的重建——按记录的 mtime 和大小确认内容没变,直接复用上次的抽取结果,不再读盘、不再 parse。本机实测一个 337 文件的工作区,重复索引 45ms,首次 991ms。边和调用解析仍然每次整图重算,这是故意的:按"全仓库唯一名"解析调用的规则本身就是全局的,一个文件里新增的符号可以让另一个从没改过的文件里的边失效。`cacheVerify: 'hash'` 用一次读盘换正确性,应对"checkout 回退旧文件但 mtime 没动"的情形。

**大工作区转后台建索引。** `structgraph_index` 按上一次索引的摘要估算工作量:文件数达到 `backgroundIndexThreshold` 就把这一轮交给宿主的 job registry,立刻返回 job id,而不是把一个工具调用挂上几分钟。`job_output <id>` 读报告,`job_kill <id>` 停掉。小工作区仍走同步路径,常见场景不多付一次 job 往返。`backgroundIndex: true` / `false` 可以强制覆盖这个估算。

**新会话开局就有索引。** agent 创建时若它所在的工作区还没有索引,插件会通过宿主的 job registry 直接在后台建一个,所以第一个结构性问题就有图可用,不用先花三轮走 `status` → `structgraph_index` → 重试。已经有索引的工作区不动(交给 watcher 维护);宿主没有 job registry 就跳过自动建,而不是阻塞会话创建。

**中文任务描述也能拿到英文候选。** `context` 按标识符词重叠排序,而中文任务里一个标识符都没有——在 adx-admin-backend 上实测,「修改报表页的分页与筛选参数」返回空。现在内置一张高频中文开发词表,把词映射成标识符候选(报表→`report`、分页→`page`/`pageSize`/`pagination`、筛选→`filter`/`search`…),追加在原文词之后;同一句任务现在会先搜 `report`、`page`、`filter`、`param`。`contextSynonyms` 可以按部署扩展这张表。

**线上有新版本时,用完工具就说一声。** 插件没法自我升级——它装在 profile 的依赖树里,改那棵树是宿主的事。所以它做次优的那件事:某个工具被调用之后,后台查一次 registry,发现线上版本比正在运行的更新,就把一条通知追加进下一步的对话,模型和用户都看得见。三个细节让它不至于变成噪音:检查只在工具用过之后才发生,一次会话里不会凭空提醒;同一条版本只提醒一次,`notifiedVersion` 落盘记着,重启桌面也不会重播;查询间隔默认六小时,查不到、超时、写盘失败都只是"没有可说的",绝不影响工具本身。registry 按 npm 自己的顺序解析——`npm_config_registry` 环境变量优先,其次用户 `~/.npmrc` 里的 `registry=`,最后才是 npm 官方地址——所以配了镜像的机器查的就是镜像。`updateCheck: false` 关掉整个检查,`updateCheckIntervalMs` 调间隔。

### `structgraph_index` —— 建索引或重建

它没有做成第十一个操作,而是单独一个工具,原因很实际:建索引可能要几分钟,查询是毫秒级,而一个工具的超时预算在注册时就写死了。合在一起就只能二选一——预算给小了,大仓库建到一半被掐;给大了,查询卡死也发现不了。

建索引永远要显式调用。任何查询都不会顺手帮你建,因为一次 `callers` 悄悄跑了四分钟,在模型看来跟工具挂掉没有区别。

没有索引的时候,`status` 不会报错,而是直接告诉模型"这里没索引,去调 `structgraph_index`"。其他操作则会明确失败——这样"还没建索引"和"建了但是空的"不会被混为一谈。

## 工作区布局与和 `codegraph` CLI 的关系

数据格式(schema 版本 4)不是我们发明的,源自 [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph)。本插件自己的文件按工作区走同一套规则:

- **已有 `.codegraph/` 目录:** 整套旧布局保持不变——`.codegraph/codegraph.db`、`status.json`、`last-error.json`、`watch-state.json` 和 `cache/extractions.json`。不做迁移,也不向 `.structgraph/` 写任何东西。
- **没有 `.codegraph/` 目录:** 使用 `.structgraph/structgraph.db`,同名附属文件都在 `.structgraph/` 下。这是新工作区的布局。

两种布局存的都是同一份 schema-v4 图。外部 `codegraph` CLI 只读写 `.codegraph/codegraph.db`,所以它已经建过索引的工作区会按旧布局规则直接拿来用;已有 `.codegraph/` 目录里由 CLI 建的索引,两边都能读。新的 `.structgraph/` 工作区不会被那个 CLI 自动发现——这里保留的是格式兼容与已有工作区兼容,不是共享默认路径。

于是:

- **已经在用 `codegraph` CLI 的?** 它的 `.codegraph/` 索引直接拿来就能查,`structgraph_index` 这一步可以跳过。
- **已有 `.codegraph/` 工作区、用本插件建过索引的?** CLI 那边照样读得懂:不迁移,也不会出现第二份数据库。
- **新工作区?** 本插件写 `.structgraph/structgraph.db`,用 `structgraph_index` 维护;如果一定要 CLI 自动发现,就得在插件首次建索引前先用 CLI 建出 `.codegraph/`。

## 为什么不干脆去 spawn 那个 CLI

完全可以做另一种插件:把 `@colbymchenry/codegraph` 自己的 CLI 包一层——`spawn` 成子进程,把它的每个命令包成一个工具,一下午就能做完。这个仓库没走这条路,理由很具体:

- **没有第二个要装的东西。** Shell 出去调 CLI,意味着宿主机得装那个二进制、还得是插件真正测过的那个版本——多一步安装,也多一个两边版本漂移不同步的风险点。这里 `npm install` 就是全部——索引器和存储都在进程内跑,不 spawn 任何东西。
- **工具越少越好,不是越多越好。** 每个工具的 schema 不管这一轮用不用都会跟着塞进 system prompt。十个各管一件事的工具(CLI 每个子命令包一个)每一轮都比这里的两个更吃这份预算——`structgraph` 的 `operation` 字段是分发,不是妥协。
- **增量的是解析缓存,不是边。**"只同步改动的文件"听起来显然更快,但这张图靠"全仓库唯一同名者胜出"这条规则解析调用关系,而这条规则是**全局**的:A 文件新增一个和 B 文件里已索引符号重名的定义,应该让原本指向 B 的边失效,哪怕 B 自己一行没改。只重新解析改动文件、**再把它自己的新边贴进去**的解析器,没法察觉到这一层。所以这里把两件事拆开:每个文件的抽取结果缓存复用(**337 个文件 991ms → 45ms**),而边每次都整图重算。该省的不是"重新解析",是重复解析;重新解析全部并重建边其实很便宜。

## 支持哪些语言

二十三种,全部内置,不需要按语言单独配置。语法按需加载,所以纯 Go 项目不会白白加载 Python 那一套。

| 语言 | 扩展名 | 语言 | 扩展名 |
|---|---|---|---|
| TypeScript | `.ts` `.mts` `.cts` | C | `.c` `.h` |
| TSX | `.tsx` | C++ | `.cpp` `.cc` `.cxx` `.hpp` `.hh` `.hxx` |
| JavaScript | `.js` `.mjs` `.cjs` | C# | `.cs` |
| JSX | `.jsx` | PHP | `.php` |
| Python | `.py` `.pyi` | Rust | `.rs` |
| Go | `.go` | Ruby | `.rb` |
| Java | `.java` | Zig | `.zig` |
| Kotlin | `.kt` `.kts` | Swift | `.swift` |
| Dart | `.dart` | Scala | `.scala` `.sc` |
| Lua | `.lua` | | |
| Solidity | `.sol` | | |
| Bash | `.sh` `.bash` | | |
| Vue | `.vue` | | |
| ReScript | `.res` `.resi` | | |

Vue 单文件组件(`.vue`)复用现有的 JavaScript、JSX、TypeScript 与 TSX 语法，不新增 wasm 语法包。扫描顶层 `<script>` 与 `<script setup>` 块，并按 `lang` 属性选择语法(`js`/`javascript`、`ts`/`typescript`、`jsx`、`tsx`；未写 `lang` 按 JavaScript)。这些块里的声明、导入、调用、继承、类型引用与实例化都保留映射到 `.vue` 原文件的行列坐标。模板与样式内容会被忽略：不建立模板表达式的调用图，也不抽取 CSS。多个 script 块会聚合，且定义 key 带块序号前缀，避免块内相同位置冲突。未闭合的标签或注释、畸形的 script 标记，以及受支持 script 块中的语法错误会记为解析问题，但可恢复内容仍会被索引；未知 `lang` 会被跳过。相对导入可解析工作区内已索引的 `.vue` 组件以及 `.ts`/`.tsx`/`.js`/`.jsx` 模块(含 index 变体)。Vue 抽取只在 JS 引擎中运行；Rust addon 仍只覆盖原四种语言。

ReScript(`.res`、`.resi`)使用 `tree-sitter-wasms` 0.1.13 随包分发的 `tree-sitter-rescript.wasm`(ABI 14;上游 `rescript-lang/tree-sitter-rescript` 提交 `6376fa028f31aa4e26ca2c8f007e322cd2a5eb4a`,MIT © 2021 Victor Nakoryakov;许可与来源见 [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-rescript.PROVENANCE.md))。模块(含嵌套模块)记为 `namespace`,类型绑定记为 `type_alias`,记录字段 `field`,变体构造器 `enum_member`,异常 `error`,`external` 声明 `function`,模块作用域 `let` 在函数体为函数时记 `function` 否则记 `variable`;局部 `let`、解构模式、记录字面量字段与装饰器不抽取。调用覆盖裸值、模块限定名、成员表达式以及管道内嵌套的调用表达式(不带括号的 `->` 不算调用)。`open`、`include` 与 `include module type of` 记为通配导入引用:解析器把模块路径的首段映射到唯一的已索引 `Name.res`;同目录没有实现文件时回退 `Name.resi`;找不到模块或同名模块位于多个目录时不形成边,嵌套模块与别名不解析。通配导入不会绑定裸调用名,裸调用仍走原有的同文件/工作区唯一规则。ReScript 没有逐声明导出关键字,`isExported` 恒为 false。该内置语法对探测到的顶层 `let` 形态需要末尾换行(缺换行的 `let x = 1` 会产生语法错误):源码原样解析,此类错误走正常解析问题路径。ReScript 抽取只在 JS 引擎中运行;Rust addon 仍只覆盖原四种语言。

**但存储端不挑语言,只认格式。** 用 `codegraph` CLI 在旧布局 `.codegraph/` 工作区里为其他语言建出来的 schema-v4 图,本插件照样查得动。表里没有的语言,在这种工作区用 CLI 建索引、用插件查,是可行的组合。

Lua 使用随包内置的上游 v0.5.0 语法构建(MIT;来源、校验和及内置原因见 [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-lua.PROVENANCE.md))。其字符串字面量 `require` 参数会记录为导入引用,但当前解析器不会把它们映射到已索引的 Lua 文件;Lua 抽取目前只在 JS 引擎中运行。

Solidity 使用 `tree-sitter-wasms` 0.1.13 随包分发的 `tree-sitter-solidity.wasm`(ABI 14;上游 JoranHonig/tree-sitter-solidity 提交 `b239a95f94cfcc6e7b3e961bc73a28d55e214f02`,MIT © 2020 Joran Honig)。该语法较旧、AST 仍不稳定:带显式值的枚举成员、顶层事件及部分较新的 `using` 写法无法完整解析,但可恢复的声明仍会被抽取。合约映射为 `class`、接口为 `interface`、库为 `namespace`;所有 `is` 基类都记为 `extends`(语法没有 `implements`)。相对 `import` 说明符会解析到已索引的 `.sol` 文件,包括别名与省略后缀的路径;`emit` 计为调用,修饰器调用头不计为调用点。Solidity 抽取只在 JS 引擎中运行;Rust addon 仍只覆盖原四种语言。

Bash(`.sh`、`.bash`)使用随包内置的上游 v0.25.1 语法构建(MIT;来源、校验和及内置原因见 [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-bash.PROVENANCE.md))。`tree-sitter-wasms` 0.1.13 的二进制即使换新解析器也会在合法的 `case ... esac` 上崩溃,因此改为随包分发上游发布资产。函数与顶层赋值(`A=1`、`export B=2`、`readonly`、`declare`、数组赋值及裸 `export NAME`)记为定义;函数内局部变量和下标目标不计入。每条 shell 命令都是 `command` 节点,所以只有当首词是本文件声明的函数名时才记为调用——外部工具、内建命令以及 `sudo`/`command`/`env` 包装器都不算调用。`source`/`.` 命令带单个静态字面量参数时记录为导入;只有点相对路径(相对导入脚本解析,因为运行时 cwd 未知)会形成边。动态/展开参数、`alias` 定义、条件或计算分派,以及首参之后的额外参数都不抽取。`export` 标记的是环境变量而非模块导出,所以 `isExported` 恒为 false。Bash 抽取只在 JS 引擎中运行;Rust addon 仍只覆盖原四种语言。

## 自动索引

三件事让图自己保持最新,不用你操心:

- **新会话开局就有当前索引。** 在一个从没建过索引的工作区开会话——或者索引已经超过十分钟——插件会在后台给它建一个。这次刷新同时是宿主重启后 watcher 的起点:监听只在一次成功的索引建立基线之后才开始,否则重启过的宿主会一直停在上一进程留下的那张图上。
- **监听默认开着。** 每个在范围内的目录都通过宿主的文件系统 seam 监听,防抖期过后触发重建;差分为空就不排重建,所以插件自己写 `.structgraph/`(旧布局则是 `.codegraph/`)不会自激。
- **重复建索引只解析变过的文件。** 每次成功的索引都会把每个文件的抽取结果落盘;下一次按 mtime+大小确认(或用 `cacheVerify: 'hash'` 比 SHA-256),命中就复用。本机实测一个 337 文件的工作区:**首次 991ms,之后每次 45ms**;改一行触发的重建,代价约等于复用其余全部文件。

另外两件事保证它不只是"新",而是"对":提交进仓库的构建产物(比如 `dist/`)按形状跳过,那些压成一两个字母的名字不会污染解析;大工作区的首次索引会转成后台 job,不会把一个工具调用挂上几分钟。

## 这个插件多了什么

相对"让 agent 去 shell 一个 CLI",这里有五件东西:

1. **没有第二个运行时。** `dsh plugin add @jktantan/dsh-plugin-structgraph` 就是全部安装——不用往 `PATH` 里放二进制、不用接 MCP server、不用维护插件与 CLI 的版本同步。
2. **索引自己会起来。** 在没索引的工作区开会话,后台就建好了;之后每次改动由 watcher 接住。
3. **模型知道自己查的是什么东西的状态。** 每次请求的提示词都带着索引多大、什么时候建的、跳过了多少生成产物——免费的,不用花一次 `status` 往返。
4. **给人用的入口。** `/structgraph status|index|files`,加上会话输入框底部统计行里可点的图谱状态胶囊。两个都不占模型回合。
5. **重建索引很便宜。** 解析缓存让重复索引在 337 个文件上从 991ms 降到 45ms,所以"回答之前先重建一次"不再是个昂贵的习惯。

## 和 `codegraph` CLI 的对比

那个 CLI 是这份磁盘格式的源头,语言覆盖也比本插件的索引器广。两者面向的场合不同:

| | 本插件 | [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) |
|---|---|---|
| **形态** | DSH 插件:两个工具、一个 `/structgraph` 命令、一个会话状态胶囊、一段提示词 | MCP server + CLI,自己装、自己接进每个 agent |
| **安装** | `dsh plugin add @jktantan/dsh-plugin-structgraph`,没有第二个运行时、不用配 MCP | 装 CLI、跑它的 setup 把 MCP server 接进各 agent、再对每个项目 `codegraph init` |
| **首次建索引** | 自动:在没索引的工作区开会话就建 | 每个项目显式 `codegraph init` |
| **索引状态** | 每轮提示词一行(规模、时间、跳过的产物)+ 会话状态胶囊 | 问它的 MCP 工具 |
| **重复索引成本** | 解析缓存,337 文件 991ms → 45ms | 本机未测 |
| **后台建索引** | 超过约 1000 文件转 `ctx.jobs` | 本机未测 |
| **入仓构建产物** | 按形状跳过(`.min.` 或平均行长 > 500) | 本机未测 |
| **语言** | 23 种内置语法 | 40+,含 ArkTS、Svelte、Terraform |
| **磁盘格式** | schema v4:新工作区 `.structgraph/structgraph.db`,旧 `.codegraph/` 工作区保持 `.codegraph/codegraph.db` | schema v4,`.codegraph/codegraph.db`(源头) |

本插件加的不是"更好的图"——是同一份图,送到 DSH 能直接用它的地方:没有第二个进程、没有 MCP 管道、模型每轮免费读到状态、人有命令、有界面。

## Rust 引擎

解析曾经是这个插件唯一明显慢的地方,原因在结构上:`parse` 加 `extractFile` 跑在宿主主线程、走 `web-tree-sitter`、一次一个文件。现在这一步交给原生 addon——`tree-sitter` 编进 Rust、rayon 一个核一个 worker——并且**已经对 TypeScript / TSX / JavaScript / JSX 生效**。

| | JS + WASM | Rust addon |
|---|---|---|
| parse + extract(336 文件,同输入) | 727ms | **110ms** |
| 整轮 walk(337 文件工作区,4 次中位) | 807–886ms | **277–336ms**(2.6–2.9×) |

整轮数字比引擎数字低,是因为 walk 不只做抽取:读文件、算哈希、缓存判定、最终写库都没变,而且那个工作区里有 3 个文件无论如何都得走 JS(见下)。没有这类文件的工作区,差距会更大。

三个要知道的点:

- **可选,而且会安静地降级。** addon 以 `.node` 平台产物分发;缺失、没构建、或者抛错时,每个文件都回退到 JS 抽取器。`engine: 'js'` 强制走老路,`'auto'`(默认)能用 addon 就用。
- **规则表不做第二份。** addon 收到的是 `LANGUAGE_TABLE` 的 JSON,靠它建匹配器,所以两个引擎在"规则怎么说"上不可能漂移——能差的只有"实现得多准",而这正是对拍测试在量的东西。
- **解析树有错的文件留给 JS 引擎。** 两份语法(WASM 0.20 vs crate 0.23/0.25)对畸形输入的恢复方式不同——真实工作区上表现为一条假定义和一处行号差 1——所以 addon 拒收这类文件,由 `walk` 按老办法抽取。宁可慢,不要错。

**它不再卡住宿主。** 0.6.0 之前 `extractWorkspace` 是同步导出:napi 调用在 JS 线程上等整批解析完,rayon 只是让它更快,没有让它不阻塞。自动索引在渲染进程里一跑,主线程就整段时间拿不回来——打开一个历史对话能把桌面拖死,实测采样 2415 个样本 100% 停在 `uv_fs_stat`、CPU 47%。现在这个调用是 `AsyncTask`,工作落到 libuv 线程池、返回 Promise:1480 个文件 644ms 的一次调用期间,事件循环照常 tick 了 53 次,最大延迟 12ms。

**二进制随 npm 一起来。** 五个平台各一个包(`@jktantan/dsh-plugin-structgraph-indexer-*`),作为本包的 `optionalDependencies` 发布,npm 按 `os`/`cpu` 只装匹配当前机器的那一个——不再需要手工把 `.node` 复制进包目录。拿不到(裁剪安装、镜像缺包、不支持的平台)就还是回落 JS。

`packages/tree-sitter/tests/rust-parity.spec.ts` 断言两个引擎在每个 fixture 上产出**逐字节相同**的抽取结果;设置 `STRUCTGRAPH_PARITY_WORKSPACE` 时还会对真实工作区做同样的断言。

**覆盖与下一步。** 目前四种语言。Python、Go、Java、C/C++、Rust、C# 等仍然走 JS 抽取器,行为完全不变;每加一种语言都需要补 Rust 侧的特判并跑一遍对拍。五平台二进制由 `.github/workflows/publish.yml` 的 `build-native` 矩阵构建,构建细节(尤其是 `npx -p @napi-rs/cli napi` 这个调用形式和 toolchain 陷阱)见 [`crates/indexer-rust/README.md`](crates/indexer-rust/README.md)。
## 宁可漏,不可错

每个调用点按固定顺序解析:先看 import 能不能指向某个已索引的文件;不行就看**调用方这个文件自己**是不是恰好只有一个同名定义——词法作用域先于全仓库说话,两个测试文件各有一个 `helper`、两个组件各有一个 `render`,都不会被当成歧义;再不行才看全仓库是不是只有一个同名定义;还不行,**就不产出这条边**,把它记进未解析计数。

同文件这一层只对裸调用生效。成员调用(`x.map()`)取的是接收者的属性,而这个解析器没有类型信息,凭一个同名本地定义连上去就是猜,不是作用域解析。

最后这条是故意的。模型是拿 `callers` 的结果去干活的——报错一个调用方,它就跑去改错文件;漏报一个,它顶多退回去用文本搜索。前者的代价高得多。但索引报告里的 `unresolved_count` 本身不等于"漏了多少"——没有类型信息,成员调用(`x.map()`)和文件自己已经 import 但没解析到工作区文件的名字,压根就不是解析器有机会settle的对象,一般项目里这两类占了未解析总数的大头。真正该拿来衡量完整度的是 `unresolved_likely_internal_count`:结构上看起来像是工作区内部调用、但没解析成的那部分。

## 命令与状态胶囊

给人用的两个入口,数据都来自同一份索引:

- **`/structgraph [status|index|files <pattern>]`** —— 报告当前工作区的索引、重建它、或列出已索引的文件;不写子命令时默认 `status`。
- **会话输入框底部统计行的图谱状态胶囊** —— 就在 token 与缓存命中率统计旁边,默认读取当前会话的工作区,不再要求手输路径。收起时显示 **图谱 N 符号**(绿),有过期文件时追加 **· M 文件待更新**(黄);未建图为 **图谱 未建立**(灰),构建中为 **图谱 构建中…**(灰),失败为 **图谱 失败**(红)。点开弹层可看只读的工作区路径、索引时间、文件/符号/边数、待更新文件数、抽取引擎与最近失败原因,并提供 **刷新索引**;还没有任何索引时提供 **建立图谱**。数据来自插件自己的 `/dsh-plugin-structgraph/api/state?root=<绝对路径>` 与 `/api/reindex`,只读当前布局选中的状态文件(`<root>/.structgraph/status.json`;旧布局工作区为 `<root>/.codegraph/status.json`)和 `last-error.json`,不开放任意文件访问。原来的 **设置 → 代码图谱** 标签页和手输路径框已撤掉,只保留这一个入口。

## 安装

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-structgraph
```

就这一条命令,装完就完事:它会拉包,还会自动 reconcile profile 的 manifest,把 `@jktantan/dsh-plugin-structgraph` 追加进 `dsh.profile.bundles`。不用手动改任何 JSON。跑完之后,`$DSH_HOME/profiles/<name>/package.json`(`$DSH_HOME` 默认是 `~/.dsh`)长这样——这里给出来是让你核对,不是让你去写:

```jsonc
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@jktantan/dsh-plugin-structgraph"]
    }
  }
}
```

想在不花 API key 的情况下确认 bundle 已配置,跑 `dsh --profile <name> --dump-default-config`。合成配置里有六条普通行:先是一条空操作的根锚点 `id: structgraph-root`,name 为 `@jktantan/dsh-plugin-structgraph`;随后是五个插件——服务(`id: structgraph`)、SQLite 存储(`structgraph-sqlite`)、tree-sitter 索引器(`structgraph-tree-sitter`)、工具(`structgraph-tool`)和面板(`structgraph-panel`)。

根锚点是 DSH Plugin Hub 按 bundle 包名匹配加载状态的条目,请保持启用。五个插件行都是普通的 profile 条目:插件列表会逐项显示它们,也可以在 profile 自己的 `cordis.patch.yml` 里按行 id 单独启用、禁用或调参——比如 tree-sitter 的 `languages`/`engine`,或工具的 `maxLimit`。bundle 的 ESM 入口 `lib/host.js` 只是这个空操作的锚点,不挂载、也不持有这五个插件。

## 包结构

装 bundle 就够了,下面这张表是给想自己拼的人看的。

| 包 | 干什么的 |
|---|---|
| [`@jktantan/dsh-plugin-structgraph`](packages/bundle) | bundle,依赖下面五个,提供那份补丁层 |
| [`@jktantan/dsh-plugin-structgraph-service`](packages/service) | 定义 `ctx.structgraph`:Provider 注册表和查询词汇 |
| [`@jktantan/dsh-plugin-structgraph-sqlite`](packages/sqlite) | 只读 SQLite 存储,负责查 |
| [`@jktantan/dsh-plugin-structgraph-tree-sitter`](packages/tree-sitter) | tree-sitter 索引器,负责建 |
| [`@jktantan/dsh-plugin-structgraph-tool`](packages/tool) | 模型可见的工具、边界和输出呈现 |
| [`@jktantan/dsh-plugin-structgraph-panel`](packages/panel) | 浏览器端包:会话输入框底部统计行的图谱状态胶囊及其详情弹层,数据来自工具包的面板路由 |

拆这么细不是为了好看。定义层不碰源码文本、也不做任何文件读写,所以存储根本不需要文件系统权限;要拿一个定义的源码,是在工具层把图查询和一次 `ctx.fs` 读取拼起来完成的——只有工具层够得着远程工作区的文件。

## 目前的局限

- **文件监听默认开启,走的是宿主的文件系统 seam。** 一次成功的 `structgraph_index` 之后就会自动开始监听那个 root:每个在监听范围内的目录一个 watch,通过 `ctx.fs.watch` 建立而不是直接用 `node:fs`,这样后端在另一个执行世界里提供的工作区,就在它真正所在的地方被监听。seam 的变化回调不携带文件名,所以重建靠"重新列举被监听的目录并与上一轮快照做差分"来触发;差分为空就不排重建,这正好让索引器自己写图目录(`.structgraph/`,旧布局则是 `.codegraph/`)的行为不会自激。后端不支持监听时会带着原因降级成手动建索引,而不是让插件失败。设 `watch: false` 可以关掉,回到纯手动建索引。在 WSL2 内核监听一个从 Windows 主机挂进来的路径(`/mnt/<盘符>/...`)时会被自动改回关闭,因为 inotify 在这种挂载上投递事件不可靠,`STRUCTGRAPH_FORCE_WATCH=1` 和 `STRUCTGRAPH_NO_WATCH=1` 可以双向覆盖这个默认值。不管监听开没开,`status` 都会直接 stat 磁盘,报出有多少已索引文件自上次建索引以来改过或被删了,调用方始终能分清"这份索引还准"和"这份索引已经飘了",不用瞎猜。
- **Git hooks 和 worktree 探测只以库函数形式提供**——`installGitHooks`/`uninstallGitHooks`(装一个 `post-checkout`/`post-merge`/`post-commit`/`post-rewrite` 钩子去跑你指定的命令,适合用不了实时监听的环境)和 `detectWorktree`(判断某个 root 是不是一个 `git worktree`,以及它的主仓库在哪)。两者都没有接进插件加载流程,也没有暴露成模型可见工具:`.git/hooks/*` 是共享的、这个包并不拥有的环境状态,装不装由调用方在自己的初始化脚本里决定,绝不自动执行。
- **提交进仓库的构建产物,按形状跳过,不靠 `.gitignore`。** 有些部署把 `dist/` 一起提交,好让服务器直接从仓库里取——这种目录既没被 gitignore,也不在内置默认目录里。可它们终究是打包器的输出:本机实测一个仓库里 25 个这样的文件占了一份 335 个源文件的图里 90% 的定义、86% 的边、92% 的未解析调用点;它们那些被压成一两个字母的名字还会和真实符号撞车,让"全仓库唯一名"规则放弃本来能连上的调用。`skipMinified`(默认开)会跳过两类文件:路径里带 `.min.` 段的,或者平均行长超过 500 字符的——大约是手写源码实测最大平均行长(约 70)的 7 倍——跳过的数量在报告里体现为 `files_minified`。这是启发式,不是接构建系统:要精确,还是把产物目录写进 `exclude`;想让它们进图,设 `skipMinified: false`。
- **排除规则是内置默认目录和项目自己的 `.gitignore` 取并集。** 编译产物落在 `node_modules`/`dist`/`build`/`coverage` 之外的目录(比如某些 TypeScript 项目编译到 `lib`)几乎总是被 gitignore 的,不排除的话,同一个符号会在源码和编译产物里各存在一份,调用解析只能在两者间随便选一个。这里只实现了 gitignore 语法的一个够用子集,不支持 `**`、字符类,也不认per-目录的 `.gitignore` 文件。想关掉就设 `respectGitignore: false`。
- **未解析尾巴可能很大,但大部分不是漏边。** `unresolved_count` 把成员调用和已 import 的名字都算进去了,这些本来就不是无类型解析器能 settle 的对象;真正反映再导出、动态派发漏了多少的,是口径更窄的 `unresolved_likely_internal_count`。
- **`context` 是按词匹配的**,把任务描述拆成标识符再找。中文任务会先经过内置词表映射成英文候选,但词表只覆盖常见开发词、不覆盖任意散文;一句没提到任何符号名、主题词又不在表里的任务,匹配质量依然很差,这里没有语义检索。
- `dsh` 本身还在 developer preview,迭代快,会有破坏性变更。

## 致谢

本项目 fork 自 [dsh-plugin-codegraph](https://github.com/CC19990113/dsh-plugin-codegraph)（作者 CC ZHAO，MIT 许可）。原版权声明 `Copyright (c) 2026 CC ZHAO` 与 MIT 许可全文保留在 [LICENSE](LICENSE) 中，本 fork 以同一 MIT 许可发布。

数据格式——`.codegraph/codegraph.db` 里的 schema 版本 4——出自 [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph)(MIT),一个面向 AI agent 的本地代码检索工具。本插件特意沿用这个格式:已有 `.codegraph/` 工作区两边仍能互读,新工作区则写 `.structgraph/`。索引器、存储和工具本身是照着 DeepSeek Harness 的插件模型另行实现的。

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 和 [Cordis](https://github.com/cordiverse/cordis)。

## 反馈

有问题或者需要支持,欢迎在 [Issues](https://github.com/jktantan/dsh-plugin-structgraph/issues) 提出。

## 许可

[MIT](LICENSE)
