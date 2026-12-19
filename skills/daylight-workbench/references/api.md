# 本地管理 API v1

默认地址 `http://127.0.0.1:4318`。推荐使用 skill 的 `scripts/workbench.py`，自动从 config.json 指向的数据目录读取凭证。

所有 `/api/v1/*` 需要 `Authorization: Bearer <本机 agent-token 文件内容>`。token 不通过接口返回，不写进 skill，不放入 shell 参数或日志。客户端不发送 Origin，服务器拒绝第三方网页 Origin。服务只监听回环地址。

当前 UI 默认完整任务列表，`tasks --scope all --status all`。日历、专注、番茄钟和独立对话接口已退役。历史数据保留，旧命令不再可用。代理凭证修复、应用更新和快速回答尚无本 Skill 客户端命令。

WorkBuddy 国内版代理来源 ID 为 `workbuddy`，使用独立网页授权和非官方模型接口，支持查询个人积分。

Qoder CN 代理来源 ID 为 `qoder-cn`。`workbench.py proxy-state` 读取来源和版本；`proxy-discover --source qoder-cn` 刷新模型目录；`proxy-prepare --file ACTION.json` 预览操作，`proxy-apply --file ACTION.json --expected-version VERSION --request-id ID` 应用已审阅操作；`proxy-login-state --source qoder-cn` 查询授权。首次登录可在代理运行时发起；更换或退出已有账号需停止代理。浏览器授权须用户完成；写入结果未知时使用原 requestId 和原参数重试。代理覆盖与限制见仓库 `docs/reverse-proxy.md`。

## 读取与导出

账户额度使用 `scripts/workbench.py proxy-quota --source qoder-cn`。来源可换成 `qoder`、`workbuddy` 或 `custom:<id>`。从 `proxy-state` 中选择支持额度查询的来源。自定义来源目前只支持官方 DeepSeek 的 Bearer 密钥，按 Key 和币种分别显示账户余额，不跨 Key 相加。查询会访问对应的服务商，不发起模型推理。没有数据时不能将余额写成零。 通过 `POST /api/v1/proxy/read` 传入 resource 字段，分别为 `qoder-cn.quota`、`qoder.credits`、`workbuddy.quota` 或 `custom:<id>.quota`。国际版 Qoder 沿用 total 和 label，其他来源返回的 buckets 使用 limit、remaining 和 unit。

- 千问办公账户积分使用 `POST /api/v1/proxy/read`，请求体为 `{"resource":"qwenwork.quota"}`。客户端命令为 `proxy-quota --source qwenwork`。响应的 `buckets` 以 Credits 表示额度，`used`、`remaining` 和 `limit` 分别为上游提供的已用、剩余和有效总额度。

- `GET /api/v1/capabilities`：实时能力表、接口版本及去重窗口。
- `GET /api/v1/state`：`{version, localDate, state}`；state 含 schema、projects、tasks、plans。
- CLI `state --query TEXT --project ID --view inbox|done|all` 返回完整 state 和筛选后的 matchingTasks。
- CLI `export --out PATH` 保存完整业务 state 到新文件，不覆盖已有文件，不导出凭证及内部请求记录。

项目：`{id,name,path,color}`。任务：`{id,title,projectId,notes,status,completedAt}`。`projectId:null` 为未归类（旧称收件箱）。状态只有 `todo`、`active`、`done`。`plans` 将日期映射到有序任务 ID 数组。

## 写入

`POST /api/v1/actions`，JSON：

```json
{
  "requestId": "a-unique-request-id",
  "expectedVersion": 0,
  "day": "2026-09-07",
  "action": { "type": "task.status", "status": "done", "id": "task-1" }
}
```

`expectedVersion` 必须取自当前读取结果。`day` 可省略，默认本机当天；重试时保留完全相同的请求体，包括是否省略 day。requestId 使用 UUID 等 8–100 位字母、数字、下划线或连字符，单次逻辑操作唯一。

成功：`{version,state,replayed,appliedVersion}`。`appliedVersion` 是该请求首次生效的版本，`version/state` 是当前状态，可能包含后续操作。最近 100 个成功请求持久化去重，跨服务重启有效；同 ID 换参数返回 409。未知结果只重试原请求，别换 ID 重新创建。

| action.type | 字段 | 行为 |
| --- | --- | --- |
| project.create | name, path?, id? | 创建项目，path 默认空，id 默认生成 |
| project.update | id, name?, path? | 仅修改提供字段 |
| project.delete | id | 删除项目及其全部任务（包括已完成任务）和日期引用；不删除本地目录 |
| task.create | title, projectId?, notes?, id? | 默认未归类，不接受日期计划参数 |
| task.update | id, title?, projectId?, notes? | 部分更新；projectId=null 移到未归类 |
| task.status | id, status | 显式设置状态；active 会暂停其他当前任务；done 写完成时间，todo 恢复/暂停 |
| task.delete | id | 删除任务并移除所有日期的引用 |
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

删除指定任务：`{"type":"task.delete","id":"实际任务ID"}`。完成、进行中和待办任务均可删除，同时清除所有日期引用。项目删除：`{"type":"project.delete","id":"实际项目ID"}`，同时级联删除项目下全部任务（包括已完成任务）及其所有日期引用，其他项目和未归类任务保留。执行前提醒项目名和任务总数。不存在的对象返回 400。

读取当前版本后再提交删除；成功后核对目标及安排引用已移除。最新一次删除可用 `{"type":"undo"}` 恢复整个被删除项目、任务、原状态及各日期安排。撤销仍需最新 expectedVersion 和新的 requestId；后续有其他写入时，undo 恢复的是那次写入，不是更早删除的对象。


## 统一任务查询（增量接口）

`GET /api/v1/tasks` 沿用 Agent Bearer 认证。`capabilities.taskQuery` 声明支持；没有这个字段的旧服务仍可用旧 `state` 命令。

参数：`scope=all`（默认 all）、`status=all|open|done`（默认 all）、`projectId`、`unassigned=1`、`query`、`day=YYYY-MM-DD`（默认服务器 localDate）。projectId 与 unassigned 互斥。open 包含 todo 和 active。非法枚举或日期返回 400，不存在项目返回 404，合法条件没有任务返回 200。

返回 `{version,localDate,selection,counts:{open,done,total},tasks}`。counts 在相同范围、归属、关键词下按所有状态统计，tasks 再按 status 筛选。读取不修改版本或数据，不包含 AI 会话。

```sh
python3 "$SKILL/scripts/workbench.py" tasks --scope all --status open
python3 "$SKILL/scripts/workbench.py" tasks --project PROJECT_ID --status done
python3 "$SKILL/scripts/workbench.py" tasks --unassigned --query '接口'
```

旧 `state --view all|inbox|done` 仍兼容：all 包含所有状态，inbox 是未归类待办的旧名称。取消 UI 收件箱入口不改变 null 归属、action 或导出合同。

## 本地扩展接口

前缀 /api/v1/extensions，Bearer 沿用本机 Agent 凭证。GET /state、/objects/:id?file=SKILL.md、/diagnostics、/operations/:requestId；POST /refresh、/prepare、/actions；GET/DELETE /probes/:id。所有未知接口先鉴权再拒绝。静态查询不启动 MCP。来源缺失时只展示空清单，不创建目录。

prepare 请求 {"action":...}，返回 normalizedAction、expectedVersion（字符串）、planId、files（真实前后内容/链接）、conflicts、impact。actions 请求 {"requestId":"UUID","expectedVersion":"...","planId":"...","action":规范化动作}；必须使用同一份审阅结果。文件、来源或接入目标变化时 409，保留输入并重新预览。相同 ID 不同内容拒绝，相同原请求成功回执可跨重启重放。

动作：skill.create(directory,content完整SKILL.md,clientId?省略为共享来源)、skill.update(id,file?,content)、skill.archive(id)、mcp.save(server,clientId?省略为共享来源)、mcp.install(id共享MCP,clientId)、mcp.toggle(id软件MCP,enabled)、mcp.archive(id)、mcp.generate(clientId)、mcp.probe(id)、binding.connect/adopt/disconnect(id,clientId)、client.save(client)、client.select(clientId,selected布尔值)、client.remove(clientId)、operation.restore(operationId)。Skill ID 从清单读取，MCP ID 与名称分别存储。archive 可用 operation.restore 恢复，恢复遇到后续文件变化不覆盖。receipt 状态 applying/applied/rolled_back/recovery_required 明确区分；外部漂移须核对文件后重试原请求。

server 字段 id/name/transport/enabled；stdio 使用 command/args/cwd/envRefs，HTTP 使用 url/headerRefs。凭据引用格式 {"请求头或变量名称":"环境变量名称"}，不接受 env/headers 明文。stdio 不经 shell 执行。mcp.probe 须明确授权，仅 initialize 和 tools/list；实际命令/端点在预览中呈现，不能作为静态诊断的隐式动作。

软件详情的 root 为软件主目录，skillsRoot 为该软件自身的 Skills 目录；state.root/skills 为 Daylight 管理来源。Codex 主目录默认 ~/.codex，可由 CODEX_HOME 指定；Codex 链接位置为 ~/.codex/skills；Pi 主目录默认 ~/.pi，链接位置为 ~/.pi/agent/skills。PI_CODING_AGENT_DIR 显式覆盖时代表 agent 目录，Skills 在其 skills 下。只发现 ~/.agents/skills 的一级子目录。

各软件按共享 Skill 建立链接。skill.create 可指定 clientId 创建私有文件，但软件私有目录不列入共享清单，不能据此使用 skill.update/archive。已有正确链接可用 binding.disconnect(includeExisting:true) 预览移除，adopt 只是可选的归属记录。同名实体或外部漂移不能覆盖。

MCP 清单通过 scope(shared/client)、clientId、serverKey、sourcePath 区分来源。软件 mcp.save 使用 serverKey 作为 server.id；mcp.install 拒绝覆盖同名服务；mcp.toggle 仅用于 toggleSupported 服务；mcp.generate 仍仅导出到 ~/.agents/mcp/generated。原生 MCP 修改只改变目标字段，其他设置、未知字段和既有凭据保留。公开计划不展开整个软件配置，secretKeys 表示隐藏并保留的字段；新凭据仅填环境变量引用。Qoder 的插值未核实，不写新引用。软件 MCP 握手和运行发现由 CLI 核对；mcp.probe 用于共享 MCP。

extensions-state 的 clients 只列出本机能定位到可执行文件的软件。仅已选中的可用 CLI 才能管理 Skills 和 MCP。命令丢失时保留历史配置和文件，恢复后刷新。

client.save 要求命令可执行，未检测到时返回 400 和 EXTENSIONS_COMMAND_NOT_FOUND。client 字段为 id（client_ 前缀）、name、command（单个命令名或可执行文件绝对路径）、root（绝对路径或 ~/ 开头）、skillsDirectory（相对目录，默认 skills）、mcpFormat（none/toml/json，默认 none，仅导出格式）、adapter（auto/manual/codex/qoder/pi/grok/claude/hermes，默认按命令匹配）。登记在 ~/.agents/daylight/clients.json，最多 50 项；不会安装或执行 CLI。仅自定义登记支持 client.remove；自动识别项有 registrationId 时可用该旧 ID 删除登记并迁移管理记录，不改链接。其他登记移除和变更接入目录前须解除已管理链接，恢复登记也受该约束。已登记软件从 state.clients 读取，不把 capabilities.clients 的内置列表当成全量列表。

CLI 自动发现只提供候选项，state.clients.selected 表示用户是否选择接入。client.select 通过审阅持久化选择到 clients.json 的 selectedClients；选择后才核对该 CLI 的共享 Skill 链接和用户级 MCP，取消选择不修改已有文件、链接和归属记录。未选择的 CLI 不能执行本地 Skill/MCP 写操作，返回 EXTENSIONS_CLIENT_NOT_SELECTED。已有明确登记及 Daylight 管理记录沿用原选择，单纯存在命令、目录或外部链接不自动接入。


代理 Web 凭证恢复：`POST /api/proxy/sources/:id/auth/repair`（Web token，非 Agent 客户端命令）用于恢复旧版凭据。由用户完成系统授权，迁入 Daylight 私有目录并静默读回成功后返回 `credentialRepaired:true, connectionChecked:false`；不包含上游连接或推理检测。失败保留当前凭证引用，可重新登录。用户交互的钥匙串授权不能由 Skill 代替。

自定义上游旧 Key 的「授权迁移」仅由用户在 Daylight 的「反向代理 → 自定义」中发起。该操作需要用户完成系统授权，未提供 Agent API 或 Skill 命令。不要让用户在对话中粘贴密钥。
