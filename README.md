# Daylight

本地个人工作台，集中管理项目任务、模型中转和客户端扩展。支持网页运行和 macOS 原生应用。

任务管理可独立使用。macOS 快捷面板支持临时问答和搜索。

## 功能

- **项目与任务**：待办列表按项目分组、已完成折叠区、项目与未归类筛选、关键词搜索和最近一次操作撤销。
- **macOS 桌面**：菜单栏任务入口、窗口关闭后驻留，以及 `⌃Space` 快速搜索。
- **扩展管理**：维护 ~/.agents 下的 Skills、MCP 与已识别的本地 CLI 接入，支持变更预览、归档与回执恢复。
- **模型中转**：Qoder、Qoder CN、千问办公、WorkBuddy、AGY、Grok、Codex、Kimi、GitHub Copilot 与自定义上游共用接入地址、API Key 和服务开关，以及模型/额度组件。
- **快捷问答**：`⌃Space` 面板中的临时单轮 AI 问答，支持多行输入、粘贴剪贴板图片、停止与重试，以及在面板里临时切换模型。
- **外观**：「设置 → 外观」可选跟随系统、浅色或深色，网页与桌面版共用同一份选择。
- **应用内更新**：侧栏「更新」页检查 GitHub Releases 的正式发布，经 Ed25519 签名与 SHA-256 校验后在应用内升级，启动自检失败时自动恢复；默认仅提醒，详见 [应用内更新](docs/updates.md)。

## 快速启动

需要 **Node.js 22.19 或更新版本**。

```sh
git clone https://github.com/liki-0814/daylight-workbench.git
cd daylight-workbench
npm ci --ignore-scripts
npm run web
```

服务就绪后自动打开浏览器，地址为 <http://127.0.0.1:4318>。无需构建 App；首次启动是空工作台，项目与任务由你创建。终端保持运行，按 `Ctrl+C` 停止服务；关闭浏览器标签不会停止服务。

安装依赖时跳过 SDK 的下载脚本；AI 使用已经安装并登录的本机 CLI。只使用任务管理时无需配置模型账号。

在设置中选择 Pi 模型后可用 ⌃Space 临时提问。问答仅使用本机 Pi CLI。「设置 → 外观」可切换浅色或深色主题。反向代理的内置来源支持独立网页登录。「扩展管理」维护 `~/.agents`，通过「CLI 配置」可将中转模型同步到 Pi。详见 [反向代理说明](docs/reverse-proxy.md)。

只启动服务、稍后手动打开页面可用 `npm start`，或 `npm run web -- --no-open`。网页与桌面版共用默认数据目录和端口，切换模式先退出正在运行的实例；端口冲突时不会自动换端口启动第二份服务。菜单栏和全局快捷键由原生 App 提供。

调试时使用独立端口和业务数据目录，后端文件改动会自动重启：

```sh
PORT=4328 WORKBENCH_DATA_DIR="$PWD/.local/web-dev" npm run dev
```

打开 <http://127.0.0.1:4328>，用浏览器开发者工具检查页面、请求和 Console。前端 JS/CSS 直接从源码提供，修改后刷新页面即可，无需打包。CLI 认证仍复用本机登录。

需要 Node 断点时，同样设置端口和数据目录运行 `npm run dev:debug`，通过 `chrome://inspect` 或编辑器连接本机 9229 端口。扩展管理仍默认读取真实 `~/.agents`；使用合成 Skill/MCP 调试写入时，按[扩展管理说明](docs/extensions.md)同时覆盖来源和客户端目录。

可使用独立端口与数据目录启动普通测试实例：

```sh
PORT=4328 WORKBENCH_DATA_DIR="$PWD/.local/dev" npm run web
```

## macOS 应用

当前构建目标为 **Apple Silicon，macOS 13 或更新版本**。构建需要 Node.js 22.19+、Python 3 和 Xcode Command Line Tools。

```sh
npm ci --ignore-scripts
npm run pack:mac -- --development
open dist/native/Daylight.app
```

上面命令生成隔离开发版。正式版需要配置固定签名身份，见[应用内更新](docs/updates.md)。

生成 DMG：

```sh
npm run dist:mac
```

产物位于 `dist/`。原生外壳使用 AppKit、WKWebView 和 JavaScriptCore；任务管理无需 Node.js，AI、扩展管理与反向代理需要本机 Node.js。Node 和 Pi CLI 均不内置。

发布版使用固定的自签名证书（未配置 Apple Developer ID 签名和公证），本地和 CI 构建默认 ad-hoc 签名；首次迁移到自签名版本需手动安装一次 DMG，见 [应用内更新](docs/updates.md)。桌面应用与网页服务默认共用 4318 端口，请分别启动。详见 [macOS 应用说明](docs/native-app.md)。

## AI 与反向代理

[临时问答](docs/ai.md) 每次处理一个问题，不关联工作台任务和历史会话。此前的对话、日历和专注数据保留在原位置，旧功能的专属接口和命令已退役。

反向代理默认手动开启，默认地址为 `http://127.0.0.1:4319/v1`。在页面中配置来源、启用模型，并将页面显示的地址和 Key 填入客户端。

提供以下接口：

```text
GET  /v1/models
POST /v1/chat/completions
POST /v1/responses
POST /v1/messages
```

不同来源支持的参数与协议有差异；无法表示的跨协议字段会明确报错。同名模型通过模型路由设置主用/备用，也可使用别名分别调用。上下文默认使用模型最高容量，可选择受上限约束的档位；最大输出独立选择，Fast 与思考强度按真实能力显示，Pi 使用同一份目录。请求记录只保存诊断元数据，缺失用量显示为“未提供”；「使用统计」页底部列出最近 40 条请求的通路、耗时和结果，可只看异常。详见 [反向代理说明](docs/reverse-proxy.md)。

### 快捷问答、图片与后端识别 / Quick answer, images and backend detection

- **Pi 检测**。可指定可执行文件绝对路径，留空时从 `PATH`、常见用户安装目录和 Homebrew 目录查找 `pi`。问答不会切换至其他 CLI。
- **快捷问答**：`⌃Space` 面板（或菜单「快捷问答与搜索…」）使用设置中的 Pi 模型，单轮回答、不写入对话历史，也不接入工作台工具。输入框可以多行（回车提交，⇧↵ 换行），生成中可以「停止」，停止或出错后可以「重试」或「重新编辑」；面板里可以临时换一个模型，只对本次面板生效，不改设置。详见 [临时问答](docs/ai.md)。
- **粘贴图片**：在 AI 模式下发送前可粘贴剪贴板图片，最多 4 张，合计不超过 2 MB（2,000,000 字节），仅支持 PNG、JPEG、WebP。单张超过 2 MB 时会在浏览器内缩放到最长边 2048 像素并转为 JPEG（原图上限 20 MB）；服务端还会校验 Base64 编码与文件头。只有图片没有文字时，默认提问「请描述并分析这些图片。」

- **Pi discovery** uses the configured executable, or searches `PATH`, common user installation directories and Homebrew locations for `pi`.
- **Quick answer**: the `⌃Space` panel (or the “快捷问答与搜索…” menu item) uses the Pi model from Settings, answers a single turn, is not saved to conversation history and has no workbench tools. The input accepts multiple lines (Enter sends, ⇧↵ adds a line); you can stop a running answer and then retry or edit the question, and you can switch to another model for this panel only without changing Settings. See [docs/ai.md](docs/ai.md).
- **Image paste**: in AI mode, before sending, paste up to 4 clipboard images, 2 MB (2,000,000 bytes) in total, PNG/JPEG/WebP only. An image over 2 MB is downscaled in the browser to 2048 px on the long edge and re-encoded as JPEG (originals up to 20 MB); the server also validates Base64 and file signatures. Images without text are sent with the prompt “请描述并分析这些图片。”

### 检查更新 / Check for updates

「更新」页（侧栏，位于「设置」之前；菜单「检查更新…」同样打开）读取 GitHub Releases 的最新正式发布（`/repos/liki-0814/daylight-workbench/releases/latest`，忽略草稿与预发布）。启动 30 秒后、每 6 小时及窗口回到前台且结果过期时自动检查；成功结果缓存 6 小时，接口受限或网络失败缓存 15 分钟后退避重试，「检查更新」跳过缓存。发布带有签名清单时可在应用内下载、校验（Ed25519、SHA-256、代码签名、签名身份）并替换。仅允许升级到更高版本，启动自检失败时自动恢复原版本；自动更新默认「仅提醒」，也可选「退出时安装」或「下载后提示重启」。无法应用内更新时（ad-hoc 签名、网页版等）保留发布页和 DMG 链接。细节见 [应用内更新](docs/updates.md)。

The Update page (sidebar, before Settings; the “检查更新…” menu item opens it too) reads the latest published GitHub Release (drafts and prereleases ignored). It checks 30 s after launch, every 6 hours, and on returning to the foreground when the result is stale; successful results are cached for 6 hours, rate-limited or failed checks for 15 minutes with backoff, and “检查更新” bypasses the cache. When the release carries a signed manifest, Daylight downloads and verifies it (Ed25519, SHA-256, code signature, signing identity), installs only newer versions and restores the original app if the launch check fails. The default mode only notifies; “install on quit” and “prompt to restart” are opt-in. Where in-app install is impossible (ad-hoc signed builds, the web edition) the release-page and DMG links remain. See [docs/updates.md](docs/updates.md).

### 常见问题 / Troubleshooting

- **「图片格式无效，请粘贴 PNG、JPEG 或 WebP 图片」**：图片类型不是 PNG/JPEG/WebP，或 Base64 数据损坏、单张编码后超限。请重新复制或另存为 PNG/JPEG 后粘贴。「图片内容与格式不符」表示文件头与声明类型不一致；「图片总大小不能超过 2 MB」请减少图片。
  **“Invalid image format”** (`图片格式无效…`): the image is not PNG/JPEG/WebP, or its Base64 payload is malformed or too large. Copy the image again or save it as PNG/JPEG first. “图片内容与格式不符” means the file signature does not match its type; “图片总大小不能超过 2 MB” means remove some images.
- **「GitHub 发布接口暂时受限，请稍后再试」**：GitHub 返回 403/429（通常是未登录 API 的速率限制）。15 分钟后自动重试，或稍后点「重新检查」；「暂时无法连接 GitHub 发布」表示网络失败，同样 15 分钟后重试。
  **“GitHub release API rate-limited”** (`GitHub 发布接口暂时受限…`): GitHub answered 403/429, usually the unauthenticated rate limit. Daylight retries after 15 minutes, or click “重新检查” later; “暂时无法连接 GitHub 发布” indicates a network failure and is retried the same way.

## 数据与本地接口

默认数据目录是 `~/Library/Application Support/Daylight/`，网页与桌面应用共用。写入采用原子替换和版本检查，并保留上一版业务数据。`WORKBENCH_DATA_DIR` 可以覆盖默认目录。

服务只监听 `127.0.0.1`。工作台管理接口和模型中转分别使用鉴权凭据。正式版默认把 Daylight 管理的上游登录凭据、自定义 API Key 和额外请求头保存在 `~/.daylight/credentials/`，日常读取无需钥匙串授权。文件内容未加密，同一系统用户运行的其他程序也能读取，请妥善保护数据和备份。升级、旧凭据清理和备份范围见[代理凭证恢复](docs/credential-recovery.md)。模型请求会发往你配置的上游，临时问答会调用本机 CLI。

应用包不包含用户任务、账号凭据、对话历史或运行日志。外部客户端可使用 [Daylight Skill](skills/daylight-workbench/SKILL.md) 管理工作台。

## 开发

开发与测试需要 **Node 22.19 或更新版本**（`package.json` 的 `engines` 是 `>=22.19.0`；`.nvmrc` 与 CI 的 `node-version: '22'` 都取 22 的最新补丁版，满足这个下限）。仓库的 `.npmrc` 启用了 `engine-strict=true`，在更旧的 Node 上 `npm ci` / `npm install` 会直接报 `EBADENGINE` 失败。

Node 22.19 or newer is required for development and tests (`engines` is `>=22.19.0`; `.nvmrc` and CI's `node-version: '22'` both resolve to the latest 22.x patch, which satisfies it). With `engine-strict=true`, `npm ci` fails fast with `EBADENGINE` on older Node.

`npm run check` 由 `scripts/check.mjs` 自动对所有受 git 跟踪的 JS/MJS 源文件（排除 `node_modules`、构建产物及 `public/components/{purify,marked}.js` 等第三方文件）执行 `node --check`，再运行各领域检查脚本；新增文件无需手动登记。启动 `createWorkbench` 的测试统一使用 `fixtures/workbench.mjs` 的 `closeWorkbench` 收尾，以关闭中转服务和保持连接。

```sh
npm run check
npm test
```

macOS 原生集成测试需要先构建 App：

```sh
npm run pack:mac -- --development
npm run test:native
python3 test/native-proxy-test.py
python3 test/native-ai-test.py
npm run test:contracts
npm run test:extensions-contracts
python3 test/native-conversations-test.py
```

Node 测试使用临时数据目录与模拟上游；原生测试针对实际 App 二进制。测试通过不代表真实账号或所有上游能力都已验证。

| 目录 | 职责 |
| --- | --- |
| `public/` | 网页、交互组件与样式 |
| `native/` | macOS 外壳、菜单栏与本地服务 |
| `core/` | 共享日期、任务规则、查询、写入契约和资源清单 |
| `extensions/` | 本地主来源、客户端接入与可恢复扩展操作 |
| `ai/` | 临时问答、后端设置和 CLI 适配 |
| `proxy/` | 统一中转服务入口，`shared/` 放公共协议、路由、存储和请求记录 |
| `proxy/{qoder,qwenwork,workbuddy,agy,grok,codex,kimi,copilot,custom}/` | 各来源的认证和推理适配；Qoder CN 复用 `qoder/cn.js` |
| `skills/` | 外部工作台管理 skill |
| `test/` | 单元测试和集成测试 |

## 文档入口

| 文档 | 内容 |
| --- | --- |
| [任务与导航](docs/tasks.md) | 任务视图、日期与状态口径、新旧链接、删除恢复 |
| [扩展管理](docs/extensions.md) | 唯一主来源、软件接入、MCP 检测与恢复 |
| [快捷问答](docs/ai.md) | 临时运行、图片、设置及接口 |
| [应用内更新](docs/updates.md) | 更新流程、签名与校验、迁移、发布步骤、测试 |
| [反向代理](docs/reverse-proxy.md) | 来源接入、参数限制、模型路由与 Pi |
| [中转架构](docs/proxy-architecture.md) | 后端/前端文件职责、公共契约、缓存状态与维护约定 |
| [开发说明](docs/development.md) | 数据存储、Skill 安装、公共组件与开发约定 |
| [macOS 应用](docs/native-app.md) | 构建、运行、打包与安装状态 |
| [代理凭证恢复](docs/credential-recovery.md) | 升级迁移、旧凭据清理与备份范围 |
| [本地管理 API](skills/daylight-workbench/references/api.md) | 外部工具读写、任务查询、版本与去重 |

贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。文档描述现行实现；已经完成的计划归入对应说明，不重复维护旧步骤。

## 许可证

Daylight 原创代码采用 [MIT License](LICENSE)。第三方代码与依赖适用各自许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
