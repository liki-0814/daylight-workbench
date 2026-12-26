# macOS 应用

原生 AppKit + WKWebView 外壳，复用系统 JavaScriptCore 运行任务逻辑。安装包不包含 Electron、Chromium、Node.js、Pi CLI 或个人 skill；窗口和快捷面板的外观跟随「设置 → 外观」的主题。需要 macOS 13 或更高版本。

构建需要 Node.js 22.19+、Xcode Command Line Tools（Swift）及 Python 3。Apple Silicon 安装包由 `npm run dist:mac` 生成到 `dist/`。将 DMG 中的 Daylight 拖入 Applications 后启动。任务管理不依赖 Node.js；AI 和反向代理模块需要本机 Node.js 22.19 或更新版本。发布版使用固定自签名证书「Daylight Release Code Signing」，正式本地与 CI 构建必须显式配置签名身份；`--development` 使用隔离 Bundle ID 和凭证服务的 ad-hoc 签名；均未配置 Apple Developer ID 签名及公证。首次从 ad-hoc 迁移到自签名版本需手动安装一次 DMG（一次性重新授权），见 [应用内更新](updates.md)。

菜单栏列出最多 12 条待办，支持标记完成和查看任务。关闭窗口后应用继续驻留，⌘Q 退出并停止本地接口。任务显示和历史数据规则见[任务与导航](tasks.md)。

临时问答和扩展管理复用同一 Node 进程，分别按需初始化。更新前检查代理和临时问答活动。AI 与代理的 Node 子进程把 stderr 写到数据目录的 `logs/sidecar.log`，目录权限 0700、文件 0600，超过 256 KB 就清空重写，看起来像凭据的整段输出直接丢弃。子进程起不来时先看这个文件。

按 ⌃Space 可全局唤出快捷面板，默认是临时 AI 问答，也可切换 Google 搜索。临时问答仅使用 Pi，每次只回答一轮，不接入工作台数据或写入工具；回答支持 Markdown 和复制，输入框可以多行，生成中可以「停止」，停止或出错后可以「重试」或「重新编辑」，面板里可以临时切换模型。问答不进入 Daylight 历史，Pi 关闭会话保存；CLI 运行文件隔离在临时目录，等待进程退出后删除。回答交付后服务端清空内容；面板收起时保留界面上的上一轮问题和答案，点击「新问题」才清空并取消仍在生成的请求；失联超过 30 秒也会清理。具体行为见 [临时问答](ai.md)。

Google 模式输入关键词后用 Google Chrome 打开结果页，输入网址（含 `localhost:3000`、`127.0.0.1:4318`）则直接打开，Chrome 未安装时回退系统默认浏览器。Esc、再次按 ⌃Space 或点击面板外部关闭；快捷键被其他应用占用时，可从菜单栏或“文件”菜单打开。面板使用系统毛玻璃材质，回答区域随内容展开，外观与主窗口保持同一主题。

「设置 → 外观」的主题可选跟随系统、浅色或深色。网页版把选择存在浏览器的 `localStorage`（键名 `daylight-theme`），首屏先读这个值再渲染，不会先亮一下再变暗。桌面版把同一份选择记在系统偏好里，重启后沿用；主窗口和快捷面板的标题栏、毛玻璃材质一起跟着换，在主窗口里改主题时快捷面板同步变化。

桌面版占用本机 4318 端口。开发网页服务与桌面应用不能同时占用该端口；如提示占用，先停止开发服务。`PORT` 和 `WORKBENCH_DATA_DIR` 可用于隔离验证。

侧栏「更新」页和菜单「检查更新…」负责检查 [GitHub Releases](https://github.com/liki-0814/daylight-workbench/releases) 的最新正式发布（不含草稿和预发布），有更新时侧栏「更新」标出「有更新」。发布带有签名清单时，应用内下载、校验并原子替换自身，失败或新版本不健康时自动回到旧版本；窗口回到前台且距上次成功检查超过 6 小时会再查一次，接口受限或网络失败时退避重试。机制、迁移与发布流程见 [应用内更新](updates.md)。测试更新器使用隔离 Bundle ID、数据目录和端口，不会替换 /Applications/Daylight.app。


原生服务通过构建生成的 `native-core.js` 加载共享业务与接口契约，不再改写源码的 import/export；具体职责见 [开发说明](development.md#网页与原生共享契约)。原生服务提供 `/api/v1/tasks` 并发布 capabilities.taskQuery，加载与网页相同的 task-view.js 选择器；routes.js 和临时问答模块随资源打包。菜单中使用“未归类”名称。任务与链接契约见 [任务与导航](tasks.md)。重新打包和原生隔离测试不会自动替换 /Applications/Daylight.app。

Pi 模型配置抽屉支持手动上下文、最大输出 Token、扩展思考、图片输入和 thinkingLevelMap。参数保存在 Daylight 的 cli/pi-sync.json，目录刷新与后续同步均保留；保存配置不会直接写入 Pi，手动或已开启的自动同步才会应用。恢复跟随目录可清除覆盖。

构建前执行 `npm ci --ignore-scripts`。`scripts/build-runtime.mjs` 将中转和扩展管理所需依赖编译为独立模块并保留完整依赖许可证；`scripts/trim-runtime.mjs` 根据浏览器页面和后台进程的依赖图裁剪资源、压缩网页代码。JavaScriptCore 的任务逻辑、扩展入口及许可证显式保留，安装包不复制 `node_modules`、测试或构建审计报告。构建报告位于 `dist/native/runtime-build.json` 和 `runtime-files.json`，便于检查依赖与资源变化。

原生构建在临时目录完成编译、签名与校验，成功后发布 App；DMG 使用压缩 HFS+ 镜像。清理构建资源不会删除工作台数据或本机 CLI 配置。
