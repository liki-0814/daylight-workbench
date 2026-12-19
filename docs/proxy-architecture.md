# 中转架构

本文描述当前工作区的实现，使用说明见 [反向代理](reverse-proxy.md)，通用开发约定见 [开发说明](development.md)。原 Grok 接入方案与中转统一计划已完成，其有效职责、兼容约定和问题记录归入本文与使用说明，不再保留实施前的目录和步骤。

## 模块边界与调用关系

| 层 | 职责 |
| --- | --- |
| 公共服务 | 组装来源、服务生命周期、鉴权、路由、管理操作与响应输出 |
| 来源适配 | 本来源认证、模型和额度解析、上游参数、请求与响应适配 |
| 前端 | 公共服务栏、来源账号、共享模型/额度组件、自定义配置草稿 |

推理：客户端 → `gateway.js` → `shared/router.js` → 来源 `execute()` → 上游 → `shared/relay.js` → 客户端。`shared/request-records.js` 记录各阶段的诊断元数据。

管理页经 `/api/proxy` 调用管理服务和来源注册表。外部 Agent 使用 `/api/v1/proxy`，写入前先预览，并校验版本和请求编号。

公共服务通过来源公开接口访问适配器；来源依赖 `shared/`，`shared/` 不导入来源目录。`ai/adapters/qoder.mjs` 是 AI 对话的 CLI/SDK 适配，与 `proxy/qoder/` 的模型 API 中转独立。

## 公共后端文件

以下路径均相对 `proxy/`。

| 文件 | 功能 |
| --- | --- |
| `sidecar.mjs` | 原生 App 的 Node 侧车入口、工作台管理鉴权、父进程退出清理 |
| `service.js` | 创建并连接各组件、监听端口、启动/停止、活动请求统计、资源关闭 |
| `gateway.js` | `/v1` 客户端鉴权、推理校验、模型路由、输出前回退、取消与请求记录 |
| `management.js` | 公共管理操作、HTTP 路由、旧管理路径兼容；AI 工具直接调用操作，不伪造 HTTP 对象 |
| `providers.js` | 内置与自定义来源注册、公开描述、动态自定义实例增删；生产及注入来源统一通过 `execute` 执行 |

### shared 公共机制

| 文件/目录 | 功能 |
| --- | --- |
| `contracts.js` | 来源快照、模型可设置字段及值校验、执行结果契约、诊断错误分类 |
| `router.js` | 聚合目录、别名、主备顺序、排除来源、冷却与来源级会话绑定 |
| `source-state.js` | 根据公开快照、目录检查和真实请求记录生成来源状态与已观察能力 |
| `request-records.js` | 一次客户端请求一条记录，包含路由尝试、阶段耗时、状态和真实用量 |
| `generation-speed.js` | 被动观测合并思考/正文/工具参数的生成速度、计数可信度和计时口径，按最近有效请求聚合 |
| `protocol.js` | 跨协议请求转换、原生响应观察、不可表示字段检查 |
| `prompt-cache.js` | Messages 缓存断点和调用方显式策略检测，不判断来源能力或保存历史 |
| `adaptive-prompt-cache.js` | 共享时长判断、有限学习状态、TTL 拒绝后的单次回退与诊断；不导入来源模块 |
| `protocols/` | Chat、Responses、Messages 请求解码、响应编码、模型列表与协议参数 |
| `llm/` | 规范消息、SSE、Chat 流解析、工具参数累积、响应组装、usage、模型 ID 解析 |
| `relay.js` | 原生 HTTP 或标准事件输出、JSON/SSE、背压、终态、取消与空闲超时 |
| `request-parameters.js` | 输出预算/强度读取与校验、别名冲突、已确认的 Kimi temperature 兼容规则 |
| `model-settings.js` | 默认模型设置和容量校验、能力上限保留、串行原子保存，适配原有 JSON 布局 |
| `catalog-cache.js` | 上游目录 TTL、并发去重、账号隔离、失效代次 |
| `account-catalog.js` | 账号变化时统一使目录/额度缓存失效，过滤旧账号迟到的检查结果 |
| `oauth-account.js` | 独立账号凭据、并发续期、设备授权、取消/退出及写入隔离 |
| `loopback-account.js` | AGY/Codex 共用本机回调、state 校验、过期、单次交换及资源关闭 |
| `oidc.js` | OIDC 签名、issuer、audience、nonce 与账号身份验证 |
| `quota.js` | 额度公共格式、数值与单位规范化，保留缺失值 |
| `store.js` | JSON 读取、原子写入与串行操作 |
| `secrets.js` | 兼容旧版钥匙串的读取、授权和清理 |
| `credential-files.js` | Daylight 私有凭据文件的路径、权限、安全读写和旧条目清理提示 |
| `credential-sessions.js` | 当前登录引用、轮换、旧登录迁移、退出与清理 |
| `tools.js` | AI state/prepare/apply 等操作、读取来源能力的审阅草稿、配置版本与操作回执 |
| `utils.js` | 少量基础工具 |

来源缓存保存上游目录；router 缓存保存聚合目录与路由，两者责任不同。保存模型默认值只重算有效目录，不触发无关来源的远程发现。请求显式值优先于已保存默认值，再由上游使用缺省值；公共机制不强加全局采样、思考或输出预算默认值。

## 来源目录与文件职责

每个来源都有 `provider.js` 和 `models.js`；需要解析额度的来源有 `quota.js`；独立账号流程放在 `auth.js`。只有存在专属协议编解码时才增加 `protocol.js`，文件数量按实际职责决定。

| 来源 | 文件 | 功能 |
| --- | --- | --- |
| Qoder | `provider.js` | 组合认证、目录、请求与流，处理 Qoder 排队和重试 |
| Qoder | `queue-retry.js` | 按账号和模型为输出前的排队重试分配错峰时隙，支持取消 |
| Qoder | `auth.js` | 账号存储、PKCE 授权、轮询、取消/退出、令牌刷新、组织信息 |
| Qoder | `transport.js` | COSY 身份、签名、专属请求头与 HTTP；签名绑定实际发送路径与正文 |
| Qoder | `body-codec.js` | 上游请求正文编码；测试用反向解码位于 `fixtures/qoder/wire.mjs` |
| Qoder | `protocol.js` | 请求封装、session/request-set/business 字段、工具续接阶段 |
| Qoder | `stream.js` | 拆开上游 SSE 包装后交给共享 Chat 流解析器 |
| Qoder | `models.js` | Qoder 目录、CLI 模型配置、原生上下文档位、专属设置和排队规则 |
| Qoder | `quota.js` | Credits、加购额度、团队包、按账号隔离的额度快照历史 |
| Qoder CN | `qoder/cn.js` | 中国站独立来源、设备登录、私有凭据和来源状态；复用 Qoder 签名及聊天协议，独立读取额度，不提供媒体 |
| AGY | `provider.js` | 认证、目录缓存、有效设置与上游执行编排 |
| AGY | `auth.js` | 独立 Google OAuth、本地凭据、静默续期及旧登录只读导入 |
| AGY | `oauth-client.js`、`client-discovery.js` | 优先读取本机 OAuth 配置，缺失时只读检测官方安装中的已知 consumer 客户端；校验登录方式和参数，不执行 CLI 或读取账号令牌 |
| AGY | `protocol.js` | 生成请求、思考配置、图片、工具、响应与签名适配 |
| AGY | `models.js` | CLI 别名与上游能力合并、Gemini 思考档位归并 |
| AGY | `quota.js` | 共享额度分组与周期解析 |
| Grok | `provider.js` | 目录/额度缓存、设置、上游执行与输出策略 |
| Grok | `auth.js` | 独立 OIDC 设备授权、本地凭据、自动续期和身份隔离 |
| Grok | `protocol.js` | Responses 请求/事件、搜索、引用、不透明 reasoning、原生响应组装 |
| Grok | `models.js` | Responses 目录、容量、推理与搜索能力 |
| Grok | `quota.js` | billing 订阅周期、百分比与未知额度解析 |
| Codex | `provider.js` | 目录、设置、参数约束、原生 Responses 与 401 刷新重试 |
| Codex | `auth.js` | 独立 ChatGPT OAuth、loopback + PKCE、签名校验与私有凭据 |
| Codex | `models.js` | 账号在线 models 目录、上游明确返回的容量与思考/速度能力 |
| Codex | `auth.js` 的 `quota()` | 独立接口尚无额度 API，返回明确未知状态 |
| Kimi | `provider.js` | 目录、额度、设置、Chat 执行和 401 刷新重试 |
| Kimi | `auth.js` | 独立设备 OAuth、本地凭据、轮询/取消/续期和稳定设备 ID |
| Kimi | `models.js` | 官方容量、thinking 类型、推理档位与模型能力 |
| Kimi | `quota.js` | usages 的订阅、周期限额与未知单位 |
| Copilot | `auth.js` | 独立 GitHub device flow、本地凭据、短期 Copilot token 与安全端点校验 |
| Copilot | `provider.js` | 目录缓存、模型设置、按声明分流 Chat/Responses/Messages、401 单次重试与账号隔离 |
| Copilot | `models.js` / `quota.js` | 上游能力与请求配额，保留未知值 |
| Custom | `sources.js` | 来源和逐 Key 配置、发现、校验、保存与删除、配置版本、私有凭据存储与旧条目迁移 |
| WorkBuddy | `auth.js`, `models.js`, `provider.js`, `quota.js` | 国内版个人积分、独立网页会话、账号隔离的目录缓存、Chat 流执行；共享凭据存储与协议转换 |
| Custom | `provider.js` | 单来源执行实例、映射、逐 Key 权限、冷却/回退/亲和性、协议转换 |
| Custom | `models.js` | 目录解析、模型校验、逐 Key 权限与容量的保守合并 |

Qoder 多出的签名传输、正文编码、SSE 拆包和重试调度对应真实协议边界。Codex/Kimi 的短原生请求适配使用共享转换，不另造薄封装；Custom 凭据由 sources 管理，官方 DeepSeek 的余额由 `custom/quota.js` 读取。Codex 已移除原 app-server RPC 额度解析器及专属测试，当前独立接口通过 `auth.quota()` 明确返回未知额度；推理和 401 重试直接使用同一 `auth.read()`。文件数量不作为来源设计目标。

来源级回退由 router 负责，Custom 内部 Key 回退由 provider 负责。模型设置不能自动把某个 Key 的权限复制给其他 Key。

## 来源接口与执行结果

| 入口 | 实际契约 |
| --- | --- |
| `snapshot()` | 返回已知身份/配置代次、认证描述、目录时间和管理能力，不触发远程发现或返回凭据 |
| `listModels(refresh)` | 返回规范化目录；refresh 为布尔值，Custom 配置目录不等同远程验证 |
| `setModel({id,field,value})` | 内置来源保存支持字段并返回有效目录；Custom 通过 sources 草稿保存，不支持即时设置时明确报错 |
| `execute(input, context)` | 发起推理，不访问客户端 HTTP response |
| `close()` | 清理来源拥有的资源 |
| `quota()`、认证操作 | 按来源声明提供，不支持额度时页面标明原因，接口拒绝 |

execute 输入为 `{raw,protocol,model,conversationId,stateful}`，context 携带 `signal/observe`。原始请求字段保留供原生适配器使用；事件适配器通过 shared 协议解码。

注入测试来源也必须提供 `execute`，返回原生 response 或标准 events，不再由注册表猜测 `forward/stream`。事件测试复用 `fixtures/proxy/provider.mjs` 的 `eventExecution`；各来源内部仍可保留专属 `forward` 或 `stream` 实现。模型选择、冷却和会话绑定由 router 管理，实际执行及输出前回退由 gateway 管理；已删除仅被旧测试调用的 `ModelRouter.stream` 和 `relay(provider)`，相应测试改走 HTTP 网关、来源 `execute` 或 `relayResult`。

- `{kind:'response', response, protocol, ...}`：保留原生 HTTP/JSON/SSE、不透明字段与 usage。
- `{kind:'events', events, renderers?, ...}`：共享 text/reasoning/tool_call/usage/finish/error 事件。Grok 可携带原生渲染策略，公共层按结果类型选择输出。

注册表描述认证方式与可用操作；模型目录描述参数能力；source-state 根据请求记录提供 generation/streaming/toolCall 观察时间。目录检查成功不等于推理、工具或 Fast 实际生效；实际档位以上游回显为准。

## 提示缓存的职责与状态

`prepareUpstreamRequest` 是各标准协议来源共用的上游请求准备入口。跨协议转换为 Messages 后，使用 `applyMessageCachePolicy` 补默认断点；Chat / Responses 之间保留可表示的缓存提示。协议转换本身不学习会话行为，也不猜测上游时长能力。

来源适配器负责确认可用的缓存能力，并提供隔离范围、会话标识和发送回调。已适配的来源统一调用 `AdaptivePromptCache.request`，由公共模块依次判断时长、添加断点、观察选择、发送请求、处理 TTL 拒绝和提交学习状态。认证刷新、路由、服务生命周期和响应转发仍归原模块负责；不增加独立网关、来源执行接口或后台保活任务。

Copilot 在原生 Messages 路径调用共享策略；Custom 仅在直接连接官方 Anthropic Messages 时调用。模型名称不参与能力推断。未知兼容端点不主动试探昂贵时长，调用方显式策略仍保留。新增支持上游时，先验证能力，再在适配器复用同一入口，不复制判断或重试代码。

学习条目仅保存以下字段：

| 字段 | 必要性 |
| --- | --- |
| `key` | 账号／来源／Key、模型与客户端会话标识的组合哈希，隔离学习结果 |
| `at` | 上次被 HTTP 成功接受的请求发起时间，判断缓存复用间隔 |
| `turn` | 最近用户输入及用户轮数的哈希，排除工具循环，并识别重复文字的新一轮输入 |
| `ttl` | 当前 5 分钟或 1 小时状态，供重启恢复 |
| `shortTurns` | 降级前连续短交互的计数，避免策略频繁切换 |
| `disabledUntil` | 仅 TTL 被拒绝时保存的截止时间，到期后删除 |

没有客户端会话标识时固定选 5 分钟，既不读取学习文件，也不生成内容指纹或保存条目。有标识时会话频率与缓存前缀分开：按 ID 查上次时间戳，系统提示和工具定义变化不重置该时间戳。最近用户输入的哈希仅用于识别新一轮交互，不用于猜测会话身份。

记录原因不写入学习文件，逐请求诊断复用已有请求记录。当前学习格式为 `schema: 2`，加载只接受上述字段，不回写未知正文或额外元数据。旧内容推断格式为派生缓存，首次新请求时重新学习，不迁移无法还原的会话身份。条目数量上限为 1000，超限按最久未使用顺序淘汰；不按会话年龄清理，以保留老会话的上次时间戳。保存复用 `store.js` 的串行及原子写入。较早请求的迟到提交不会覆盖较新样本。HTTP 失败不提交；流式 HTTP 成功接受不等于生成最终成功，学习也不作为缓存写入证明。

本模块只保存频率估计，不拥有真实缓存。首次长停顿、上游驱逐、缺少或错误复用会话标识、前缀变化及最小缓存长度都会限制效果。具体选择规则、使用限制和实测边界见[提示缓存与自适应时长](reverse-proxy.md#提示缓存与自适应时长)。

## 前端文件

`public/proxy/` 保存浏览器页面模块；`proxy/` 保存服务端中转。两者通过管理 API 连接。来源共用同一套布局和样式，Custom 使用相同模型控件但保留完整草稿保存事务。

| 文件 | 功能 |
| --- | --- |
| `public/proxy.js` | 页面、来源标签、模型路由标签与可见性/销毁组装 |
| `public/proxy/api.js` | 工作台鉴权、HTTP/JSON、超时、错误、URL 编码 |
| `public/proxy/state.js` | 一份公共状态、按来源缓存资源、请求去重、失效代次、授权状态与轮询 |
| `public/proxy/service-panel.js` | 公共开关、地址/Key、协议示例、端口/自动启动/Node 配置、停止确认 |
| `public/proxy/source-page.js` | 认证描述驱动账号栏、授权操作、来源状态、挂载模型和额度 |
| `public/proxy/model-list.js` | 模型分组、启停、容量、推理强度、Fast；即时保存与草稿模式共用 |
| `public/proxy/model-options.js` | 容量档位、最高值过滤、Fast 映射的纯函数 |
| `public/proxy/quota-panel.js` | 公共额度卡、单位/周期/时间、未知/过期状态、可选趋势 |
| `public/proxy/custom-sources.js` | 多来源与逐 Key 编辑、发现、未保存保护、保存/删除事务 |
| `public/model-routes.js` | 主备顺序、排除与重试，使用相同 API 客户端 |
| `public/proxy.css` | 中转公共样式；复用 design-system 与 button/select/section |
| `public/components/proxy-drawer.js` | 抽屉、确认、脏状态与焦点恢复 |

公共状态使用一份轮询器，隐藏暂停、恢复刷新。模型首次展开或显式刷新时获取，额度展开后获取并按周期更新；同资源去重，不同来源互不阻塞。来源身份/配置改变后旧响应不能覆盖新状态；失败保留有效数据和编辑输入。

### 模型容量与额度

模型统一展示名称、启用、上下文、最大输出、上游默认和支持的推理强度。支持 Fast 才显示开关：Qoder 使用原生 fast，Codex 映射 priority；Grok 上游独立 Fast 模型保持独立模型。

上下文预设为 256000、353000、500000、1000000，只显示不超过真实上限的值，并保留实际最高值与已有有效选择。没有显式覆盖时默认最高值；选回最高值清除覆盖。输出档位独立使用 4096、8192、16384、32768 等，并受输出上限约束；未知上限禁用选择，不造默认值。

`contextLimit/outputLimit` 是原始能力上限，`contextWindow/maxOutputTokens` 是有效客户端容量。降低容量后仍可恢复最高值；Pi 从同一目录导出。Qoder 原生请求选择足够大的真实窗口，不把 353k 等客户端容量直接当成不存在的上游档位。页面没有独立输出预算输入框；历史预算配置与客户端显式请求继续按原协议规则处理。

额度返回 `checkedAt` 和 `buckets`，每桶保留 id/name/unit/group/period、已知 limit/used/remaining、usedPercent/resetsAt，Qoder 可带 history。单位有 credits/percent/tokens/requests/CNY/USD/unknown；只知道百分比不能反推绝对数量。未知值不等于零，额度快照不等于按 token 估算的费用。

## 管理入口与兼容

页面使用工作台管理鉴权，与 `/v1` 的客户端 Key 分开。

| 公共入口 | 功能 |
| --- | --- |
| `GET /api/proxy/status`、`GET /sources`、`GET /requests` | 服务、来源公开状态与诊断记录，不自动生成 |
| `POST /api/proxy/service`、`POST /settings` | 开关、端口与自动启动；活动请求停止需确认 |
| `GET /api/proxy/key`、`POST /key/rotate` | 客户端 Key 与轮换 |
| `POST /api/proxy/check` | 公共连接检查 |
| `POST /api/proxy/runtime` | 仅原生外层处理 Node 配置 |
| `GET /api/proxy/sources/:id/status`、`GET /models`、`POST /models/setting`、`GET /quota` | 来源状态、目录、即时模型设置、公共额度 |
| `POST /api/proxy/sources/:id/auth/:operation`、`GET /auth/poll` | 来源声明的授权操作与轮询 |
| `POST /api/proxy/sources/:id/check` | body 指定 kind 为 catalog 或 inference；后者才发生成请求 |
| `/api/proxy/custom/sources` 与 `/sources/{save,delete,discover,key,credentials,migrate-key}` | 自定义配置和受控凭据读取；测试为 `/api/proxy/custom/test` |
| `GET/POST /api/proxy/routes` | 模型路由查询/保存 |

表内缩写路径沿用同一前缀。来源 ID 必须 URL 编码，Custom 为 `custom:<配置 ID>`。认证操作使用固定允许列表。外部 Agent 的 `/api/v1/proxy` 契约见 [接口说明](../skills/daylight-workbench/references/api.md)。

旧 `/api/qoder`、`/api/agy`、`/api/grok`、`/api/codex-proxy`、`/api/kimi-proxy`、`/api/custom-proxy` 继续映射同一管理操作，保持原方法、响应与测试副作用。共享配置仍使用历史 `qoder/` 数据路径，登录凭据存储见[代理凭证恢复](credential-recovery.md)。原生同协议保留搜索/引用/reasoning/签名，跨协议不能无损表示时明确拒绝。

## 来源能力与管理工具

每个内置 provider 导出一份 `sourceDescription`，生产 snapshot 与注册表的兼容描述共用它。来源 `snapshot().authentication.operations` 声明可用授权操作，`listModels()` 中的 `settingFields` 声明每个模型可修改字段。外部 Agent 管理工具从实际来源目录枚举来源，使用 `/api/proxy/sources/:id`，不按来源名称枚举字段或授权路径；字段的通用类型和能力校验位于 contracts，实际保存仍由 provider 或 Custom 的完整配置事务处理。未声明的字段与授权操作拒绝执行。

Custom 的 `models.js` 声明草稿可编辑字段，通过 sources 的公开配置提供给工具；逐 Key 权限与保存事务保持独立。来源 `capabilities.pi` 按 Pi API 名称给出已知不兼容原因，中转 service 将它带入共享客户端目录；cli/pi-config 不再根据来源名称决定协议限制。未声明限制不补造验证证据。

历史管理路径及旧配置资源名称的映射只留在 management 的兼容层，tools 通过注入的兼容读取函数保留旧资源响应。来源在 `capabilities` 中声明 `startupDiscovery` 和 `publicModelNames`；注册表据此处理启动发现、公开名称及 Qoder 模型 ID 后缀。连接状态由 `snapshot()` 公开，状态接口只叠加路由检查错误，不按来源名称重建状态。没有公开快照的测试适配器只获得保守的默认快照，公共注册表不读取其私有缓存。新增来源时实现能力与执行入口并在 providers 注册，公共工具和 Pi 不需要增加来源名称分支。`test/source-capabilities.test.mjs` 核验声明式发现、名称、连接状态，以及陌生来源 ID 的设置、授权、重试和 Pi 限制。

能力迁移按“启动发现 → 名称转换 → 连接状态”落地：先以来源描述替代启动列表，再将名称及后缀规则显式配置化，最后把账号已配置时的 Qoder 连接语义留在 Qoder 自身快照中。各步保持原目录、路由、设置和页面状态契约。旧管理接口的响应差异仍属于 management 兼容层，不在这轮迁移中删除。

## 问题记录：并行工具历史导致 Qoder 502

2026-10-03 定位：共享 Responses 转换把同一轮两个 function_call 拆为两条 assistant 消息，工具结果排列在两条消息之后，下游校验拒绝。共享转换已恢复同轮工具分组。

错误链为上游连接 HTTP 200 → 包装内业务错误 400 invalid_request_error → Qoder provider_error → Daylight 502。单工具成功、并行工具复现失败，修复后短合成历史返回 OK；问题不在 COSY 签名、正文编码或 Pi 并行执行。

回归位于 `test/protocol-normalization.test.mjs`、`test/qoder.test.mjs` 和 Pi 集成检查。诊断可记录安全的 upstreamErrorStatus/upstreamErrorCode，缺失保持缺失，不保存上游错误正文、提示词、工具参数或凭据。

## 验证与后续维护

2026-10-03 此次重构的记录：

- `npm run check`、200 项 Node 测试通过，覆盖协议、参数、缓存竞态、容量/设置、公开契约、兼容路径和前端状态。
- 原生浏览器使用隔离模拟来源检查六个页面、容量/强度/Fast 保存、Custom 草稿保护与路由；960px 无横向溢出。
- App 构建、`test/native-test.py`、`test/native-proxy-test.py` 通过；侧车测试使用模拟 Qoder，覆盖认证、流式、自动启动、父进程清理和缺失 Node 恢复。
- 本机 Pi 库通过 Chat/Responses 配置格式检查，以及 Responses 的模拟流式思考、工具调用和结果续接。
- 0.4.0 DMG 与镜像内 App 签名已校验；本地 App 已替换并启动，安装包与构建包一致，业务/配置摘要保留、代理自动启动。详情见 [macOS 应用记录](native-app.md#本地-040-打包记录)，安装核验不代替真实上游回归。

此前真实 Pi → Qoder 的并行工具短历史验证只证明原缺陷修复；2026-09-30 的 Grok 实测覆盖文本、图片、结构化输出、工具回传和搜索，属于重构前证据。上述记录不代表重构后六个真实账号或全部协议已完成端到端验收，也未重放真实会话。

2026-10-16 独立账号与公共组件复用的补充记录：

- `npm run check`、454 项 Node 测试通过；其中 `test/account-reuse.test.mjs` 的 14 项回归覆盖账号切换、迟到目录检查、授权取消、关闭清理、来源元数据一致性及 Copilot 原 Keychain 格式兼容。
- 打包资源通过本机 Pi 库的模拟工具调用和结果续接：Kimi/Grok/Codex 使用 Responses，Copilot 覆盖三个协议。真实 Copilot 账号通过 Pi Messages 完成工具调用及结果续接，两次请求均记录为 Copilot、HTTP 200；该证据不代表其他独立账号或全部模型已完成真实推理。
- 本机 App 已构建、签名校验并替换；业务数据、AI 会话、已有登录记录、Pi 配置与 CLI 登录文件保留。此阶段 AGY 目录失败仍会暂停 Pi 全量自动同步；后续已改为下文的按来源同步。

后续应补充各来源真实账号回归；默认不改真实客户端配置。修改公共代码执行 `npm run check`、`npm test`；涉及原生资源/进程执行相应原生测试与构建。新增来源先实现公开接口、认证描述和能力目录，再注册；避免复制页面或在公共推理层增加来源名称分支。

重命名资源时同步检查 server.mjs 和 native/Server.swift 静态允许列表、native/Proxy.swift 管理转发、scripts/check-proxy.mjs、构建依赖图与动态入口。安装包继续裁剪不可达模块，保留许可证；SDK 对话适配与纯模型 API 中转分别验证。


来源基础信息统一在 `core/proxy-sources.js` 定义。Node 与桌面 helper 共用 `GET/POST /api/proxy/view` 和 `qoder/view.json`。服务启动或保存显示设置时，来源注册表按可见标签更新参与转发的适配器集合，聊天路由、媒体网关和 Pi 共用这一范围。自定义上游使用同一个“自定义”标签开关。保存时校验配置版本，成功后使相关目录缓存失效，并触发已开启的 Pi 自动同步。隐藏期间保存账号登录和单个模型的设置。

保存来源显示、模型开关、自定义来源或路由时，如果代理设置已生效、Pi 文件写入失败，管理接口在成功响应中附带 `piSyncError`。页面展示失败原因。可在 CLI 配置中查看变更并重新同步，原代理设置继续生效。

### 公共账号认证与页面

`shared/oauth-account.js` 负责 Daylight 自有凭据、单次并发续期、轮换刷新令牌、授权轮询及取消后的写入隔离；`shared/oidc.js` 验证签名、issuer、audience、nonce 与账号身份。Kimi / Grok / Copilot 复用同一设备授权流程，来源适配器保留请求编码、账号读取和令牌格式差异；AGY / Codex 复用 `shared/loopback-account.js` 的本机回调；来源仅实现授权参数与令牌/身份交换。Copilot 兼容原钥匙串条目和 GitHub 凭据格式，短期 Copilot token 仍单独换取。来源只输出公开账号信息与身份指纹，不输出令牌。AGY 使用独立的本地会话，旧登录仅在首次兼容导入时读取；退出后不再导入。

`shared/account-catalog.js` 统一绑定账号变化与目录/额度缓存失效，并阻止旧账号检测结果覆盖新状态。管理层也按认证代次过滤迟到检测结果。

`public/proxy/source-page.js` 统一渲染账号、登录、刷新登录、退出及授权提示。`state.js` 以认证代次丢弃取消/退出前的迟到回复。外部 Agent 管理走公开认证契约与变更预览；授权 URL 中的 ID-token hint 不进入工具结果。Pi 从同一模型目录生成配置，不读取上述来源的 CLI 凭据。

### Pi 按来源同步

`cli/pi-config.js` 复用同一套预览、版本校验、写入事务、备份和恢复流程。来源临时失败时，当前路由仍能确认属于该来源的已启用模型可保留原定义，标记为 `retained`。来源隐藏、模型关闭或路由排除后失去最后一个参与来源的模型会从 Pi 移除。参与来源写入 `cli/pi-sync.json` 的 `modelSources`，同名模型可对应多个来源。目录告警使用 `catalogWarning`，协议、地址或 Key 变化与保留配置冲突时用 `catalogError` 阻止写入。

回归覆盖健康来源新增/移除/容量/价表更新、失败模型原样保留、跨重启的来源集合、未知归属、共享模型、默认值/私有头保护、恢复及外部修改冲突。AGY 回归覆盖回调校验、PKCE、取消/拒绝/过期、并发续期、退出竞态、原凭据兼容导入、目录权限与迟到账号结果。真实 AGY 推理和 Pi 调用已在用户完成独立登录后验证，范围见下文。

2026-10-16 本轮验证：`npm run check`、456 项 Node 测试、签名 App 构建与原生数据服务测试通过；打包资源使用本机 Pi 1.2.0 完成 Kimi/Grok/Codex/AGY 的模拟 Responses 工具调用及续接，Copilot 完成三个协议的模拟回归。隔离浏览器验收覆盖部分同步、AGY 授权/取消/刷新/退出、空结果和焦点恢复；六个来源在 1440px 与 900px 下公共布局锚点一致，无横向溢出。源码及安装包未包含本机 AGY OAuth 客户端配置值。

### AGY 独立登录后的真实验证

2026-10-16 14:27（Asia/Shanghai），在已安装的 App（代码提交 `1966434`）上使用真实 AGY 账号验证；配置及请求摘要见 [AGY 验证记录](verification/proxy/agy-independent-login.json)。

| 模型 | 实际上游模型 | Messages 文本推理 | Pi Responses 工具调用与结果续接 |
| --- | --- | --- | --- |
| `gemini-3.8-flash` | `gemini-3.8-flash-low` | 通过，回答 17 + 25 = 42 | 通过，调用 calculator 后回传 42，模型正确续答 |
| `claude-opus-4-6-thinking` | `claude-opus-4-6-thinking` | 通过，回答 17 + 25 = 42 | 通过，调用 calculator 后回传 42，模型正确续答 |

Pi 检查使用本机 Pi 1.2.0 的 `ModelRuntime` 和临时模型/认证配置，通过已安装 App 的 HTTP 网关发起 Responses 请求。每个模型分别完成一次原生 Messages 文本请求、一次 Pi 流式工具调用、一次工具结果续接。6 条请求均记录为 `provider: agy`，客户端与上游 HTTP 状态均为 200、结果为 `completed`；工具调用记录确认观察到工具事件。测试按请求指定 low 思考强度，没有改动保存的默认值。

前后比对的 20 个受保护配置文件摘要一致；Pi 的 models/settings/auth 文件、默认模型、思考档位、个性化设置及已有登录记录未变，临时配置已清理。该结果覆盖上述两个模型和两条调用路径，不代表其他模型、全部协议组合或长会话均已验证。
