> **风险提示。** 免费网页聊天会自动化操作 `chat.deepseek.com`。这可能违反 DeepSeek 的服务条款：DeepSeek 可能限制或封禁用于该桥的网页账号。只有在接受该风险时才启用和使用。生产环境或对外分发请优先使用官方的 `DeepSeek Account` 或 API 密钥路由。

组合包挂载免费网页聊天桥，并在它启动的代理之上声明一个提供方路由。该路由以 **Free web chat** 出现在模型选择器中，包含 `deepseek-web-chat` 与 `deepseek-web-reasoner` 两个模型。

在 DSH 桌面端，桥驱动内嵌的 **Chat** 标签页。打开该标签页一次，在 `https://chat.deepseek.com/` 登录，然后切回 Harness；已登录的 guest 会保持连接，无需单独的 Chrome 窗口。在 Web 或其他部署中，桥改为通过 DevTools 协议驱动 Chromium 标签页：用 `--remote-debugging-port=9222` 启动 Chrome 并打开 `https://chat.deepseek.com/`。

`FREECHAT_TOKEN` 必须与 `server.token` 相同；代理监听 `127.0.0.1:8788`，其他 bearer token 一律返回 `401`。

组合包插入两行：`freechat`（代理、会话记忆、轮换）与 `llm-pi-ai-free-web`（`openai-completions` 路由）。profile 可以覆盖任一行的 `config`；随附取值依照包内的 `cordis.patch.example.yml`。如果 profile 自己已经插入 `freechat`，启用组合包前必须把该行改成覆盖。
