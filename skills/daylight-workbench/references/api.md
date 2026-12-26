# 本地管理 API v1

默认地址 `http://127.0.0.1:4318`。推荐使用 skill 的 `scripts/workbench.py`，自动从 config.json 指向的数据目录读取凭证。

所有 `/api/v1/*` 需要 `Authorization: Bearer <本机 agent-token 文件内容>`。token 不通过接口返回，不写进 skill，不放入 shell 参数或日志。客户端不发送 Origin，服务器拒绝第三方网页 Origin。服务只监听回环地址。

## 能力覆盖矩阵

Web 列路径相对 `/api`，Agent 列相对 `/api/v1`。扩展与代理方法、参数见下文。测试列为 `test/` 下的 `*.test.mjs` 文件名，标注服务或客户端覆盖范围。Skill 入口按任务、扩展、代理和 Pi 分节。

| 能力 | 服务入口 | Web API | Agent API | workbench.py 命令 | 支持状态与测试 |
| --- | --- | --- | --- | --- | --- |
| 能力与全量状态 | capabilities、server.mjs | GET /state | GET /capabilities、/state | capabilities、state、export | 支持，导出在本地完成，core、agent-api |
| 任务筛选 | taskQuery | /state 后本地筛选 | GET /tasks | tasks | 支持，旧 state 视图兼容，agent-api |
| 项目与任务写入、撤销 | prepareTaskWrite、applyAction | POST /task-actions、PUT /state | POST /actions | apply | 支持语义动作，agent-api |
| 扫描、详情和诊断 | createExtensionsService.handle | /extensions/* | /extensions/{state,refresh,objects/:id,diagnostics} | extensions-state、extensions-refresh、extension-detail、extensions-diagnostics | 支持，skill-client |
| Skill、MCP、CLI 绑定与恢复 | prepare、apply、transactions.receipt | /extensions/* | /extensions/{prepare,actions,operations/:id} | extensions-prepare、extensions-apply、extension-operation | 支持，依赖适配器，skill-client、extensions-transactions |
| 共享 MCP 探测 | createProbes | /extensions/probes[/:id] | /extensions/probes[/:id] | extension-probe-start、extension-probe-get、extension-probe-cancel | 需授权，skill-client |
| 代理状态、发现、检查与记录 | createProxyTools | /proxy-tools/{state,discover,test,requests} | /proxy/{state,discover,test,requests} | proxy-state、proxy-discover、proxy-test、proxy-requests | 支持，skill-client |
| 来源、模型、路由、服务与授权 | createProxyTools | /proxy-tools/{prepare,apply,loginState} | /proxy/{prepare,apply,loginState} | proxy-prepare、proxy-apply、proxy-login-state | 网页授权需人工，proxy-tools、workbuddy |
| 额度及兼容资源 | createLegacyReader | /proxy-tools/read | /proxy/read | proxy-read、proxy-quota | 按来源支持，workbuddy、skill-client |
| Pi 预览、同步与恢复 | createPiConfig | /cli/pi/* | /proxy/{read,prepare,apply} | pi-state、pi-prepare、proxy-prepare、proxy-apply | 支持，pi-config、skill-client |
| Pi 原生加载 | binding.connect、Pi get_commands | /extensions/* | /extensions/{prepare,actions} | extensions-prepare、extensions-apply | 仅 Skill 链接，无 Pi MCP 适配器。发现由宿主验证，见 scripts/verify-extension-clients.mjs |
| 旧凭据修复、迁移及新 Key 输入 | createManagement、CustomSources | /proxy/sources/:id/auth/repair、/proxy/custom/sources/migrate-key、/proxy/custom/save | 无 Skill 安全输入流程 | 无 | 仅人工，凭据修复不代表连接成功 |
| AI 设置与临时问答、应用更新 | AI 服务、应用更新处理器 | /ai/*、/app/update、/app/updater | 无 | 无 | 仅 Web 或桌面端 |
| 代理统计、元数据、显示与密钥 | createManagement | /proxy/{statistics,model-metadata,view,key,key/rotate} | 无 | 无 | 仅 Web 或桌面端 |

日历、专注、番茄钟和独立对话的外部操作已退役，旧对话文件留在原处不被读写。对照当前服务的 `capabilities` 使用命令，缺失能力时提示升级。动作与选项文件可用 `--file -` 和 `--options-file -` 从标准输入读 JSON。`extension-detail --file` 指向 Skill 内的相对路径。

## 任务读取与导出

- `GET /api/v1/capabilities`：实时能力表、接口版本及去重窗口。
- `GET /api/v1/state`：`{version, localDate, state}`；state 含 schema、projects、tasks。旧数据文件里的 `plans` 只读保留到下一次成功写入，之后不再出现。
- CLI `state --query TEXT --project ID --view inbox|done|all` 返回完整 state 和筛选后的 matchingTasks。
- CLI `export --out PATH` 保存完整业务 state 到新文件，不覆盖已有文件，不导出凭证及内部请求记录。

项目：`{id,name,path,color}`。任务：`{id,title,projectId,notes,status,completedAt}`。`projectId:null` 为未归类（旧称收件箱）。状态只有 `todo`、`active`、`done`。`plans` 已停止维护，删除任务或项目不再清理其中的引用。

## 写入

`POST /api/v1/actions`，JSON：

```json
{
  "requestId": "a-unique-request-id",
  "expectedVersion": 0,
  "action": { "type": "task.status", "status": "done", "id": "task-1" }
}
```

`expectedVersion` 必须取自当前读取结果。顶层 `day`（`apply --date`）已不再处理：不校验、不回显、不创建日期安排，传什么都会被忽略；action 内仍拒绝 `day`、`today`、`planDay`。重试时保留完全相同的请求体。requestId 使用 UUID 等 8–100 位字母、数字、下划线或连字符，单次逻辑操作唯一。

成功：`{version,state,replayed,appliedVersion}`。`appliedVersion` 是该请求首次生效的版本，`version/state` 是当前状态，可能包含后续操作。最近 100 个成功请求持久化去重，跨服务重启有效；同 ID 换参数返回 409。未知结果只重试原请求，别换 ID 重新创建。

| action.type | 字段 | 行为 |
| --- | --- | --- |
| project.create | name, path?, id? | 创建项目，path 默认空，id 默认生成 |
| project.update | id, name?, path? | 仅修改提供字段 |
| project.delete | id | 删除项目及其全部任务（包括已完成任务）；不删除本地目录 |
| task.create | title, projectId?, notes?, id? | 默认未归类，不接受日期计划参数 |
| task.update | id, title?, projectId?, notes? | 部分更新；projectId=null 移到未归类 |
| task.status | id, status | 显式设置状态；active 会暂停其他当前任务；done 写完成时间，todo 恢复/暂停 |
| task.delete | id | 删除任务 |
| batch | actions | 1–100 条原子操作；任何一步失败不保存，不能嵌套 batch/undo |
| undo | 无 | 恢复最近一次全局写入前的业务数据；版本继续增加，去重记录仍保留 |

新增对象可指定客户端生成的 ID，以便在一个 batch 内创建后引用。例如：

```json
{
  "type": "batch",
  "actions": [
    {"type":"task.create","id":"draft-task-unique-id","title":"用户明确的任务","projectId":"实际读取到的项目ID"},
    {"type":"task.status","status":"active","id":"draft-task-unique-id"}
  ]
}
```

不提供外部 toggle 操作，避免重试把完成变成未完成。网页内部的完整状态接口不应用于 skill，使用以上受版本保护的语义接口。

400 表示输入或业务条件不合法；401 表示认证失败；409 表示版本冲突或 ID 被复用；5xx/超时的写结果可能未知，先保留原请求。无副作用的读取可重试，写入客户端不自动重试。

## 删除与恢复

删除指定任务：`{"type":"task.delete","id":"实际任务ID"}`。完成、进行中和待办任务均可删除。项目删除：`{"type":"project.delete","id":"实际项目ID"}`，同时级联删除项目下全部任务（包括已完成任务），其他项目和未归类任务保留。执行前提醒项目名和任务总数。不存在的对象返回 400。

读取当前版本后再提交删除；成功后核对目标已移除。最新一次删除可用 `{"type":"undo"}` 恢复整个被删除项目、任务和原状态。撤销仍需最新 expectedVersion 和新的 requestId；后续有其他写入时，undo 恢复的是那次写入，不是更早删除的对象。


## 统一任务查询

`GET /api/v1/tasks` 沿用 Agent Bearer 认证。`capabilities.taskQuery` 声明支持；没有这个字段的旧服务仍可用旧 `state` 命令。

参数：`scope=all`（默认 all）、`status=all|open|done`（默认 all）、`projectId`、`unassigned=1`、`query`。`tasks --date` 仍会发出顶层 `day`，服务端不再处理：不校验、不回显、不按日期筛选，任何取值都不影响结果。projectId 与 unassigned 互斥。open 包含 todo 和 active。非法枚举返回 400，不存在项目返回 404，合法条件没有任务返回 200。

返回 `{version,localDate,selection,counts:{open,done,total},tasks}`。`localDate` 是本机当天，不参与筛选；`selection` 只回显实际生效的条件。counts 在相同范围、归属、关键词下按所有状态统计，tasks 再按 status 筛选。读取不修改版本或数据，不包含 AI 会话。

```sh
python3 "$SKILL/scripts/workbench.py" tasks --scope all --status open
python3 "$SKILL/scripts/workbench.py" tasks --project PROJECT_ID --status done
python3 "$SKILL/scripts/workbench.py" tasks --unassigned --query '接口'
```

旧 `state --view all|inbox|done` 仍兼容：all 包含所有状态，inbox 是未归类待办的旧名称。

## 本地扩展接口

前缀 `/api/v1/extensions`。静态查询不启动 MCP，来源缺失时返回空清单，不创建目录。未知接口先鉴权再拒绝。

| 方法与路径 | 命令和输入 |
| --- | --- |
| GET /state、POST /refresh | `extensions-state` 读取清单，`extensions-refresh` 发送 `{}` 强制重新扫描 |
| GET /objects/:id?file=SKILL.md、GET /diagnostics | `extension-detail --id ID [--file SKILL.md]`，`extensions-diagnostics` 静态诊断 |
| POST /prepare、POST /actions | `extensions-prepare --file ACTION`，`extensions-apply --file NORMALIZED --expected-version VERSION --plan-id PLAN --request-id UUID` |
| GET /operations/:requestId | `extension-operation --id UUID` 查询持久回执 |
| POST /probes | `extension-probe-start --id MCP_ID --expected-version VERSION` 发 `{"id":"MCP_ID","expectedVersion":"扩展清单版本"}`，返回检测记录 `id` |
| GET /probes/:id、DELETE /probes/:id | `extension-probe-get --id PROBE_ID` 查询，`extension-probe-cancel --id PROBE_ID` 取消运行中检测 |

探测只针对启用的共享 MCP，启动会运行指定命令或访问端点。直接启动遇到清单版本变化或检测并发已满（最多两个）返回 409。另一入口 `mcp.probe` 走预览与事务，提交返回 `probeId=requestId`。回执成功只说明已确认，重放不会重新启动。按检测 ID 查询 `status`（running、succeeded、failed、timed_out、cancelled），成功时核对 `tools`、`toolCount`、`serverVersion` 与 `protocolVersion`。检测默认超时 15 秒，配置变化可取消旧检测。进程重启或记录淘汰后查询返回 404，需明确授权才能重新启动。

prepare 请求 {"action":...}，返回 normalizedAction、expectedVersion（字符串）、planId、files（真实前后内容/链接）、conflicts、impact。actions 请求 {"requestId":"UUID","expectedVersion":"...","planId":"...","action":规范化动作}；必须使用同一份审阅结果。文件、来源或接入目标变化时 409，保留输入并重新预览。相同 ID 不同内容拒绝，相同原请求成功回执可跨重启重放。

动作：skill.create(directory,content完整SKILL.md,clientId?省略为共享来源)、skill.update(id,file?,content)、skill.archive(id)、mcp.save(server,clientId?省略为共享来源)、mcp.install(id共享MCP,clientId)、mcp.toggle(id软件MCP,enabled)、mcp.archive(id)、mcp.generate(clientId)、mcp.probe(id)、binding.connect/adopt/disconnect(id,clientId)、client.save(client)、client.select(clientId,selected布尔值)、client.remove(clientId)、operation.restore(operationId)。Skill ID 从清单读取，MCP ID 与名称分别存储。archive 可用 operation.restore 恢复，恢复遇到后续文件变化不覆盖。receipt 状态 applying/applied/rolled_back/recovery_required 明确区分；外部漂移须核对文件后重试原请求。

server 字段 id/name/transport/enabled；stdio 使用 command/args/cwd/envRefs，HTTP 使用 url/headerRefs。凭据引用格式 {"请求头或变量名称":"环境变量名称"}，不接受 env/headers 明文。stdio 不经 shell 执行。mcp.probe 须明确授权，仅 initialize 和 tools/list；实际命令/端点在预览中呈现，不能作为静态诊断的隐式动作。

软件详情的 root 为软件主目录，skillsRoot 为该软件自身的 Skills 目录；state.root/skills 为 Daylight 管理来源。Codex 主目录默认 ~/.codex，可由 CODEX_HOME 指定；Codex 链接位置为 ~/.codex/skills；Pi 主目录默认 ~/.pi，链接位置为 ~/.pi/agent/skills。PI_CODING_AGENT_DIR 显式覆盖时代表 agent 目录，Skills 在其 skills 下。只发现 ~/.agents/skills 的一级子目录。

各软件按共享 Skill 建立链接。skill.create 可指定 clientId 创建私有文件，但软件私有目录不列入共享清单，不能据此使用 skill.update/archive。已有正确链接可用 binding.disconnect(includeExisting:true) 预览移除，adopt 只是可选的归属记录。同名实体或外部漂移不能覆盖。

MCP 清单通过 scope(shared/client)、clientId、serverKey、sourcePath 区分来源。软件 mcp.save 使用 serverKey 作为 server.id；mcp.install 拒绝覆盖同名服务；mcp.toggle 仅用于 toggleSupported 服务；mcp.generate 仍仅导出到 ~/.agents/mcp/generated。原生 MCP 修改只改变目标字段，其他设置、未知字段和既有凭据保留。公开计划不展开整个软件配置，secretKeys 表示隐藏并保留的字段；新凭据仅填环境变量引用。Qoder 的插值未核实，不写新引用。软件 MCP 握手和运行发现由 CLI 核对；mcp.probe 用于共享 MCP。

extensions-state 的 clients 只列出本机能定位到可执行文件的软件。仅已选中的可用 CLI 才能管理 Skills 和 MCP。命令丢失时保留历史配置和文件，恢复后刷新。

client.save 要求命令可执行，未检测到时返回 400 和 EXTENSIONS_COMMAND_NOT_FOUND。client 字段为 id（client_ 前缀）、name、command（单个命令名或可执行文件绝对路径）、root（绝对路径或 ~/ 开头）、skillsDirectory（相对目录，默认 skills）、mcpFormat（none/toml/json，默认 none，仅导出格式）、adapter（auto/manual/codex/qoder/pi/grok/claude/hermes，默认按命令匹配）。登记在 ~/.agents/daylight/clients.json，最多 50 项；不会安装或执行 CLI。仅自定义登记支持 client.remove；自动识别项有 registrationId 时可用该旧 ID 删除登记并迁移管理记录，不改链接。其他登记移除和变更接入目录前须解除已管理链接，恢复登记也受该约束。已登记软件从 state.clients 读取，不把 capabilities.clients 的内置列表当成全量列表。

CLI 自动发现只提供候选项，state.clients.selected 表示用户是否选择接入。client.select 通过审阅持久化选择到 clients.json 的 selectedClients；选择后才核对该 CLI 的共享 Skill 链接和用户级 MCP，取消选择不修改已有文件、链接和归属记录。未选择的 CLI 不能执行本地 Skill/MCP 写操作，返回 EXTENSIONS_CLIENT_NOT_SELECTED。已有明确登记及 Daylight 管理记录沿用原选择，单纯存在命令、目录或外部链接不自动接入。

## 模型与代理接口

前缀 `/api/v1/proxy`。只有 `state` 使用 GET，其余均 POST。按 `proxy-state` 的 `sources`、`routes`、`operations` 与动态来源能力选择动作。自定义来源的管理 ID 从来源行取，额度查询用 `custom:<id>`，路由保留返回的完整 ID。

| 路径 | 命令 | 请求与结果 |
| --- | --- | --- |
| GET /state | `proxy-state` | 配置 version、service、sources、routes、operations，读取目录可能访问上游 |
| POST /discover | `proxy-discover --source ID` | `{"sourceId":"qoder-cn"}` 刷新目录，读取 models |
| POST /test | `proxy-test [--source ID]` | `{}` 检查已开启的本地代理 /v1/models，`{"sourceId":"qoder-cn"}` 检查指定来源目录。返回 ok、message，不推理 |
| POST /requests | `proxy-requests [--limit 20]` | `{"limit":20}`，整数 1–1000，默认 20。records 最新在前，每条带 `outcome`，上游明确返回结束原因时另带 `finishReason`（原样保存上游字段，缺失即上游未返回），失败记录带 `error` 诊断字段，另有 retained、matched、error |
| POST /loginState | `proxy-login-state --source ID` | `{"sourceId":"workbuddy"}`，要求来源支持 poll，核对 login、connected 和 error |
| POST /read | `proxy-read --resource NAME [--options-file FILE]` | `{"resource":"pi.state","options":{}}`，options 必须是对象，支持资源见下 |
| POST /prepare | `proxy-prepare --file ACTION` | `{"action":…}`，返回规范化 action、impact、requiresKey、requiresKeys，Pi 动作另返回 version |
| POST /apply | `proxy-apply --file ACTION --expected-version VERSION --request-id UUID` | `{action,expectedVersion,requestId}`，响应 ok、action，授权时可能含 login |

两条写命令的文件只放 action。普通操作使用 `proxy-state.version`，Pi 见下节。审阅影响后才提交。代理独立保留最近 100 个成功请求，requestId 格式同任务。结果不明时先读状态，仅用原 ID 与原参数重试，重放返回 `replayed:true`。同 ID 换参数或版本已变化返回 409，不盲目换 ID。代理写入不使用扩展 planId。

失败记录的 `error` 含 `category`、`code`、`status`、`hint`，以及按格式安全保留的 `upstreamMessage`、`reason`、`summary`、`param`、`upstreamRequestId`。`upstreamMessage` 是上游错误正文里能直接给人看的那句话，最多 400 字符，纯文本正文也能读到；像 HTML/JSON、base64 图片、带账号密码的地址、含凭据的内容不记。`reason` 和 `summary` 是已知错因的分类和中文说明。`code` 为 `model_not_found` 时 `reason` 说明路由卡在哪一步（`source_disabled`、`source_unavailable`、`catalog_not_ready`、`model_disabled`、`unknown_model`），`hint` 是修复建议；这类错误不会触发备用来源重试。

### 读取资源和额度

- `pi.state` 只接受 `api` 和 `refresh`，`pi.prepare` 接受 Pi 同步选项。`qoder.login` 是兼容登录状态读取，有待授权流程时会轮询。其他来源用 `proxy-login-state`。
- `proxy-quota --source ID` 查询已登录来源，支持 `qoder.credits`（ID 为 qoder）、`qoder-cn.quota`、`qwenwork.quota`、`workbuddy.quota`、`agy.quota`、`grok.quota`、`kimi.quota`、`codex.quota`、`copilot.quota` 和 `custom:<id>.quota`。仅在实际来源支持时可用。会访问服务商，不发起推理，无数据不能记为零。
- Qoder 国际版沿用 total 和 label，其他来源按 buckets 的 limit、remaining、unit 解读。千问办公 `proxy-quota --source qwenwork` 用已登录账号读取积分，Credits 的 used、remaining、limit 分别是已用、剩余和有效总额度。WorkBuddy 国内版使用独立网页授权与非官方模型接口，支持个人积分。自定义来源仅支持官方 DeepSeek 的 Bearer 密钥，按 Key 和币种分别展示，不跨 Key 相加。

### 代理动作

| action.type | 除 type 外的字段和约束 |
| --- | --- |
| source.save | source 对象。新建省略 id，更新使用现有 id。公开字段 name、baseUrl、protocol（chat/responses/messages）、auth（bearer/x-api-key/none）、enabled、models、endpoint、modelsEndpoint、defaultMaxTokens、keys。每个 keys 条目只传 id、enabled、models，禁止传密钥和请求头。改地址前核对已有凭据去向 |
| source.enabled、source.delete | 自定义 sourceId，前者另需布尔 enabled。删除会移除模型和保存的 Key |
| model.setting | sourceId、模型 id、field、value，按模型 settingFields 及允许的范围选择。自定义来源的 settingFields 含 `isVL`，可设布尔值声明模型支持图片输入 |
| route.save | 模型 id、完整来源顺序 order、可选 excluded 子集。保留可用首选来源，更新清除旧会话来源绑定 |
| service.settings、service.enabled | 停止时修改 port（1024–65535）与布尔 autoStart。启停用布尔 enabled，停止前核对活动请求 |
| auth.login、auth.cancel、auth.refresh、auth.logout | sourceId，按 authentication.operations 发起、取消、刷新或退出。用户完成网页授权。Qoder 和 Qoder CN 首次登录可在运行中发起，更换或退出已有账号需先停代理 |

例如 `{"type":"source.save","source":{"name":"待接入","enabled":false,"baseUrl":"https://example.com/v1","protocol":"chat","models":[{"id":"public","upstreamId":"upstream"}]}}`。先预览，按实际来源替换示例值。需要新 Key 时由用户在 Daylight 输入。

自定义来源的模型可带 `isVL` 布尔值声明视觉能力，`source.save` 的 `models` 和 `model.setting` 都能设置。目录发现会从上游的 `capabilities.vision` 和 `supports_image_in` 读出该值，并记在 `upstreamCapabilities` 里，用来区分手动设置和上游声明。`isVL` 只说明模型能收图片，不代表某个 Key、上游或本机代理真的能跑通图片请求。

### Pi 动作和版本

`pi-state [--api API] [--refresh]` 读取 `pi.state`，可强制刷新目录。`pi-prepare [--api API] [--file FILE]` 读取 `pi.prepare`，文件只含 options，命令行 api 覆盖文件同名值。API 可选 `auto`（默认）、`openai-responses`、`openai-completions` 或 `anthropic-messages`。省略时按当前同步设置。核对返回的 ids、changes、defaultChanged、脱敏 config 和可选 settings。只有 `pi-prepare` 的返回带实时速度扩展：`changes` 除模型外还有一条 `extensions/daylight-streaming-usage.js`（新增、需要更新或已接入），`streamingUsage` 给出文件路径、状态和 `useProviderTokens`，`settings` 可能带 `tokenSpeed.providerOverrides.daylight.useProviderTokens`。

`auto` 按模型原生协议直通，逐模型解析接口：`responses` → `openai-responses`、`chat` → `openai-completions`、`messages` → `anthropic-messages`。只在模型声明的原生协议里选，跳过来源 `capabilities.pi` 声明不兼容的协议；声明自适应思考的模型先看 `messages`，其余按 `responses`、`chat`、`messages` 的顺序，都不匹配时用 `openai-responses`。返回的 `api` 是本次请求的模式，每个模型的 `configuration.api` 是实际生效的接口。解析为 `anthropic-messages` 的模型在自己条目上写入去掉 `/v1` 的 `baseUrl`，其余继承 provider 的 `/v1`，provider 级 `api` 固定为 `openai-responses`。固定协议仍可用，固定后所有模型统一走该协议；`cli/pi-sync.json` 里已保存的固定协议不会自动变成 `auto`，需要显式传 `auto` 再同步。目录不可用的保留模型沿用 Pi 文件里已有的 `api` 和 `baseUrl`；固定协议下保留模型已写入的接口与所选协议不一致时，`catalogError` 会阻止写入。

**全部 Pi 写入必须使用同一 API 下 `pi-state.version` 作为 `--expected-version`。** 核对 `pi-prepare` 和 `proxy-prepare` 的 version 与该值相同，变化则重新读取并审阅。用 `proxy-prepare` 和 `proxy-apply` 传入同一个 `{"type":"pi.apply","options":{"api":"openai-responses","defaultModel":"实际模型ID"}}` 等动作。不得混用 `proxy-state.version`。每次写后重新读取 Pi 状态。

| action.type | options | 行为 |
| --- | --- | --- |
| pi.configuration | api?、modelOverrides | 保存个性化供后续同步使用，不立即改写 Pi 模型文件 |
| pi.apply | api?、defaultModel?、modelOverrides? | 全量同步到 providers.daylight，保留其他 providers，文件变更前备份。默认模型必须在当前目录中。同时写入实时速度扩展 `extensions/daylight-streaming-usage.js`，并在 `settings.json` 打开 `tokenSpeed.providerOverrides.daylight.useProviderTokens: true`，保留其他 provider 的覆盖和 `daylight` 下已有字段 |
| pi.automatic | api?、enabled 布尔值 | 开启时立即全量同步并跟随后续变化，关闭时停止自动同步。扩展或模型配置被外部改过时自动同步暂停并报错，需用户手动同步确认 |
| pi.restore | `{}` | 先用不带 --api 的 pi-state 核对 pi.canRestore、pending 和版本。关闭自动同步并恢复上次接入备份（含扩展文件），外部修改冲突时拒绝覆盖并保留备份 |

modelOverrides 按当前模型 ID 映射配置，可含正整数 contextWindow、maxTokens，布尔 reasoning，包含 text 的 input（可加 image），cost 与 thinkingLevelMap。提供完整的当前模型覆盖集合，`{}` 清除当前模型的覆盖。input 未写时跟随模型 `isVL`（true 为 `["text","image"]`，否则 `["text"]`）；手工写的 input 优先于这个默认，所以手工关掉图片后，即使上游声明支持视觉也不会写入 `image`。目录失败时核对 catalogWarning、retained、obsolete 和 catalogError，不能将保留项当作上游本次发现。文件同步成功不代表独立 Pi 已加载或模型可推理；扩展写入后要在 Pi 里执行 `/reload` 才会加载。

## 仅人工操作

代理 Web 凭证恢复：`POST /api/proxy/sources/:id/auth/repair`（Web token，非 Agent 客户端命令）用于恢复旧版凭据。由用户完成系统授权，迁入 Daylight 私有目录并静默读回成功后返回 `credentialRepaired:true, connectionChecked:false`；不包含上游连接或推理检测。失败保留当前凭证引用，可重新登录。用户交互的钥匙串授权不能由 Skill 代替。

自定义上游旧 Key 的「授权迁移」仅由用户在 Daylight 的「反向代理 → 自定义」中发起。该操作需要用户完成系统授权，未提供 Agent API 或 Skill 命令。不要让用户在对话中粘贴密钥。
