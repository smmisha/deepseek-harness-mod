组合包挂载免费网页聊天桥，并在它启动的代理之上声明一个提供方路由。该路由以 **Free web chat** 出现在模型选择器中，包含 `deepseek-web-chat` 与 `deepseek-web-reasoner` 两个模型。

桥通过 DevTools 协议驱动已登录的 Chrome 标签页：用 `--remote-debugging-port=9222` 启动 Chrome 并打开 `https://chat.deepseek.com/`。`FREECHAT_TOKEN` 必须与 `server.token` 相同；代理监听 `127.0.0.1:8788`，其他 bearer token 一律返回 `401`。

组合包插入两行：`freechat`（代理、会话记忆、轮换）与 `llm-pi-ai-free-web`（`openai-completions` 路由）。profile 可以覆盖任一行的 `config`；随附取值依照包内的 `cordis.patch.example.yml`。如果 profile 自己已经插入 `freechat`，启用组合包前必须把该行改成覆盖。
