# 临时问答


⌃Space 快捷面板只使用本机 Pi CLI，复用设置中的模型与思考强度，每次只发送一个问题。输入框为空时可直接用左右箭头切换 AI 问答与 Google，焦点留在输入框；有内容、输入法选字或使用修饰键时保留光标操作。回答完成后可阅读、复制。关闭或点击面板外部只收起面板，再次唤起保留上一轮问题和答案；点击「新问题」才清空并重新开始，生成中点击新问题会取消请求。

面板在 AI 模式、发送前可粘贴剪贴板图片：最多 4 张，解码后合计不超过 2 MB（2,000,000 字节），仅 PNG、JPEG、WebP（常量见 `core/ai-images.js`）。单张超过 2 MB 时浏览器先缩放到最长边 2048 像素并转为 JPEG 质量 0.85，原图上限 20 MB；缩略图可移除，点击可放大预览，Esc 或点击背景关闭。服务端（`ai/images.mjs`）再次校验数量、类型、Base64 编码、总大小与 PNG/JPEG/WebP 文件头，`/api/ai/quick` 请求体上限 4,000,000 字节。只有图片时默认提问「请描述并分析这些图片。」。请求中不能另行指定后端或模型。

临时问答仅在内存中传递问题与答案。Pi 使用独立临时目录，禁用会话保存、工具、扩展、MCP、Skill、上下文文件与提示模板。回答交付后服务端释放内容，面板失联超过 30 秒或运行超过 5 分钟时取消请求并清理。

设置中的 Pi 模型按「模型名称 · 来源」展示。成功读取目录后，上次保存但已不在目录中的模型会单独标为「已失效」。读取失败可刷新重试。重新选择并保存前，快捷问答沿用原配置，不会自动切换模型。模型 ID 包含供应商前缀。旧版 Codex 与 Qoder 问答后端不再接受新请求，其他来源的模型中转不受影响。

## 服务边界

应用内不再提供多轮聊天、历史管理、工具调用、工作台变更草稿和项目级 Skill 自动安装。旧会话文件保留在原数据目录。临时问答使用单独的运行目录，模型设置与历史记录分开保存。反向代理、扩展管理以及外部 Agent 的独立接口继续可用。

| 功能 | 服务 | Web 接口 | Agent、客户端和 Skill | 验证 |
| --- | --- | --- | --- | --- |
| Pi 与设置 | `createAIService` | `GET /api/ai/backends`、`GET /api/ai/settings`、`POST /api/ai/settings` | 仅工作台 | `scripts/verify-quick-browser.mjs` |
| 模型发现 | `createModelDiscovery` | `POST /api/ai/discover` | 仅工作台，可能启动本机 CLI | `test/web-cli-test.py` |
| 临时问答 | `createQuickAnswers` | `POST /api/ai/quick`、`GET /api/ai/quick/:id`、`POST /api/ai/quick/:id/cancel` | 仅工作台，提交问题会调用所选模型 | `scripts/verify-quick-browser.mjs` |
| 历史对话 | 已退役 | 旧会话接口返回 404 | 旧命令已退役 | `test/native-conversations-test.py` |

所有工作台问答接口校验本机会话。外部 Skill 不提供读写旧对话的命令。模型中转的 `/v1/chat/completions` 和其他推理协议不受对话页下线影响。
