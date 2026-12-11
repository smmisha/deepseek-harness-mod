---
description: "基于单会话免费网页聊天的本地 OpenAI 兼容代理：持久的本地会话记忆、自动会话轮换，以及把文本形式的调用还原为原生 tool_calls 的提示级工具桥。"
kind: "package-reference"
---

# @deepseek-ai/dsh-freechat

[English](README.md) | 中文

## 概述

把 OpenAI 客户端——或 harness 本身——指向一个已登录的 DeepSeek 网页账号。本包把一个 `chat.deepseek.com` 页面变成一条本地 OpenAI 兼容路由：通过 loopback 提供 `POST /v1/chat/completions`，把会话记忆持久化为 JSONL，在调用方历史分叉或超出消息、token 预算时自动轮换，并用提示级桥把 `<tool_call name="…">{…}</tool_call>` 文本还原为 harness 执行的原生工具调用。harness 通过自己的 `openai-completions` 提供方行访问该路由，因此 agent 循环、会话日志与工具管线都不受影响。自动操作网页聊天可能导致账号受限。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>

## 使用本包

在 profile 上挂载该插件，并让一条提供方路由指向它启动的代理：

```yaml
- insert:
    - id: freechat
      name: '@deepseek-ai/dsh-freechat'
      config:
        server: { host: 127.0.0.1, port: 8788, token: local-token }
        transport: { kind: cdp, pollMs: 300, idlePolls: 3, readyTimeoutMs: 60000 }
        cdp: { port: 9222, url: https://chat.deepseek.com/ }
        storage: { directory: .freechat }
        connectors: { file: mcp.servers.json }

    - id: llm-pi-ai-free-web
      name: '@deepseek-ai/dsh-llm-pi-ai'
      config:
        providers:
          free-web:
            api: openai-completions
            baseURL: http://127.0.0.1:8788/v1
            apiKeyEnv: FREECHAT_TOKEN
            models:
              - id: deepseek-web-chat
                name: DeepSeek Web Chat
                contextWindow: 128000
                maxTokens: 8192
```

本包中的 `cordis.patch.example.yml` 是该 patch 的完整版本。`FREECHAT_TOKEN` 必须与 `server.token` 取值相同；对其他凭据，代理一律返回 `401`。

桌面部署改用 `transport: { kind: electron-guest }` 并去掉 `cdp` 段：桌面应用通过 Host IPC 通道提供 guest 端口。示例中的 `cdp` 段配置独立的浏览器部署。

端点：

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/v1/models` | 模型注册表中可用的路由。 |
| `POST` | `/v1/chat/completions` | 流式或一次性补全。 |
| `POST` | `/admin/threads/:id/reset` | 关闭某个会话的当前网页会话；下一轮会轮换。 |
| `GET` | `/admin/state` | 供脚本与其他本地客户端读取的模型描述与会话行（代次、轮次、活跃标记）。 |
| `GET` | `/healthz` | 存活检查。 |

轮换预算为 `context.maxMessages`、`context.maxTokens`、`context.replayTail` 与 `context.maxCharsPerMessage`。请求的模型若不在注册表中，会以 `400 MODEL_NOT_FOUND` 拒绝，而不会转发给账号无法使用的路由。

### 插件页卡片

`src/client/` 是浏览器端：插件页上的一张 `plugins.item` 卡片，其一句话说明介绍该桥接，其页面列出路由与每个会话一行（代次、轮次、最近更新、活跃标记），并可关闭某个会话的当前网页会话。页面通过 Host Remote `freechatAdmin`（`state` 与 `resetThread`）访问桥接，它直接读取内核与模型注册表，因此代理的 bearer token 留在 Host 上，浏览器从不访问 loopback 源。

该卡片具备 `dsh.client` 清单、`./client` 导出、`tsdown.client.ts` 打包、生成的 `./typert` 与 `./remote` 接口，以及 `tsconfig.client.json` 接口。它有意不在随附的 Web 组合中：默认产品隔离禁止在 `packages/bundle/web-app` 中放入实验性包。加载本包的 profile 需自行添加该行；没有卡片时，代理及其管理路由同样可用。

### 传输

`transport.kind: electron-guest` 是桌面端路径。桌面应用在自己的 Chat 标签页内嵌已登录的聊天页面，并通过 Host IPC 通道自动提供 guest 端口：`DesktopIpcGuestPort` 把每个脚本发送给 Electron 主进程，并解析与之匹配的结果。桌面部署不需要另外启动 Chrome、不需要调试端口，也不需要外壳发布服务；用户只需在该标签页中登录一次。

在桌面应用之外，`transport.kind: cdp` 驱动 Chromium 标签页。用持久化 profile 和调试端口启动 Chromium，然后登录聊天一次：

```text
chrome.exe --remote-debugging-port=9222 --remote-allow-origins=* --user-data-dir=<persistent-dir> https://chat.deepseek.com/
```

`CdpGuestPort` 附加到一个专用标签页并驱动现有的 DOM 传输；它从不读取 cookie 或 token。页面仍停留在登录界面时，一轮会以可操作的错误失败，而不会一直挂起。仅 Web 的部署仍然需要该浏览器，因为账号由已登录的页面会话提供。外壳也可以提供自己的 `freeChatGuestPort` 服务，其优先级高于桌面 IPC 回退；`loopback` 不需要浏览器。

<a id="understand-the-implementation"></a>

## 理解实现

一个请求依次经过五个阶段：

1. **规范化。** `kernel/messages.ts` 把每条线上消息投影为确定的文本加指纹。工具结果变为 `<tool_result>` 块；助手的工具调用以 `<tool_call>` 文本重放。
2. **规划。** `kernel/context-window.ts` 把调用方指纹与 `ThreadState.synced` 比较。共同前缀短于已同步历史，说明调用方改写、压缩或切换了对话，计划会轮换；否则把增量发送给当前会话，并丢弃助手的回声，因为网页聊天已经保存了它们。
3. **驱动。** `kernel/kernel.ts` 在 `SessionLock` 下为每个会话持有一个当前 `WebChatSession`，因此同一账号的两个 harness 请求不会交错。传输失败会丢弃该会话；下一轮从记忆恢复，而不是继续一个已经不存在的页面。
4. **解析。** `tools/tool-parser.ts` 从回答中流式输出文本与完整的调用，并保留任何仍可能成为标签的后缀。
5. **提交。** 该轮追加到 `threads/<id>.jsonl` 与索引，流以一个 `finish` 帧结束；回答调用了工具时，其 `reason` 为 `tool_calls`。

`transport/loopback.ts` 是供测试以及只使用代理的部署所用的脚本化传输。`transport/electron-guest.ts` 通过 `GuestPort` 驱动桌面端已登录的 `<webview>`：填写输入框、提交，并轮询渲染出的回答，直到停止控件消失。`transport/desktop-ipc.ts` 是桌面 Host 提供的端口：它针对每个脚本通过 `process.send` 发送一个 `freechat-guest-evaluate` 请求，解析匹配的 `process.on('message')` 响应，并在 30 秒内没有回答时让该脚本失败。这两种实现都不读取 cookie、存储或 token。

`connectors/registry.ts` 解析 `mcpServers` 文档，校验每个条目，并把两种形式规范化为 harness MCP 管理器使用的扁平条目：`command` 选择 stdio 传输，`url` 选择可流式 HTTP。

<a id="further-exploration"></a>

## 进一步探索

- [`@deepseek-ai/dsh-llm-pi-ai`](../../llm/llm-pi-ai/README.zh.md) —— 指向本代理的 `openai-completions` 提供方路由。
- [`@deepseek-ai/dsh-mcp-manager`](../../mcp/mcp-manager/README.zh.md) —— 使用规范化连接器条目的服务群。
- [`@deepseek-ai/dsh-client-ui-work-mode`](../../client/ui-work-mode/README.zh.md) —— 已嵌入已登录聊天页面的桌面 guest。

<a id="model-experience"></a>

## 模型体验

### 工具协议与目录

#### 模型看到什么

调用方提供工具时，组合后的系统约定会追加一个 `<tool_protocol>` 块（给出确切的调用形式）和一个 `<available_tools>` 列表；列表中每个工具包含名称、截断到 400 字符的描述，以及截断到 2,000 字符的 JSON 参数文档。调用方不提供工具时系统约定保持原样，因此普通聊天请求与不经桥接发送的请求逐字节相同。

#### Token 影响

一个固定的协议块，加上所提供工具各一条声明；增量随提供的工具目录增长，调用方不提供工具时不存在。

#### KV Cache 影响

在所提供工具集不变时，工具目录是组合后系统约定的稳定尾部。增加或删除工具会改变该约定，因此规划器把调用方历史视为分叉，打开新的网页会话，从而丢弃上游前缀缓存。

### 轮换前导与重放历史

#### 模型看到什么

替换当前会话时只发送一条重建的提示：重置说明、放在 `<instructions>` 内的系统约定、每条更早消息各一行 `- <角色>: <首行>` 摘要，以及 `<recent_conversation>` 内最新的 `context.replayTail` 条消息原文。没有已提交会话状态的首次轮次则原样发送调用方消息。工具结果以 `<tool_result call_id="…" name="…">` 块出现，重放的助手调用以 `<tool_call id="…" name="…">` 块出现；调用方重复已投递的历史时，会收到 `Continue from your last message.`。

#### Token 影响

替换当前会话时，上下文重建为这一条消息：每条摘要行只保留一条更早消息的首行，截断到 160 字符，原文尾部由 `context.replayTail` 限界。复用的会话只追加新消息，并丢弃网页聊天已持有的助手回声；越过 `context.maxMessages` 或 `context.maxTokens` 时改为替换会话，每条消息在计入前按 `context.maxCharsPerMessage` 截断。

#### KV Cache 影响

轮换会丢弃上游前缀缓存，因为替代的对话从新的前导开始。复用的会话只发送增量，因此前缀保持可复用；并且本包不会在当前会话内重排提示，所以缓存命中意味着调用方历史延伸了已投递的历史。

<a id="known-limitations-and-deferred-work"></a>

## 已知限制与延期工作

- **自动操作网页聊天可能导致账号受限。** 桥通过站点自身页面驱动 `chat.deepseek.com`。DeepSeek 可能限制或封禁用于此目的的网页账号；插件页会在使用卡片前说明该风险。请勿在不能承受损失的账号上启用此桥。
- **桌面 guest 端口依赖桌面应用。** `transport.kind: electron-guest` 优先使用外壳提供的 `freeChatGuestPort` 服务，否则使用桌面 Host IPC 通道；两者都不可用时会以可操作的错误失败。仅 Web 的部署仍使用 `cdp`，因此提供该浏览器属于部署的一部分。
- **需要手动登录一次。** 两种面向浏览器的传输都无法完成认证：CDP 附加到持久化的 Chromium profile 并驱动页面，桌面路径驱动用户已登录的 Chat 标签页。账号登录前，各轮会以可操作的消息失败。默认选择器按已登录的英文/俄文网页聊天校准；站点重新部署并更改哈希类名时需要在此重新校准。
- **存储是 JSONL，而非 SQLite。** `ThreadStore` 为每个会话拥有一个只追加文件，外加 `index.json`。该接口的存在使 `node:sqlite` 或 `dsh-storage-sqlite` 实现可以在不改动内核的情况下替换它。
- **假定只有一个网页账号。** 锁按会话而非按账号串行化，因此两个会话共用同一个已登录页面。多账号路由不在范围内。
- **工具参数原样转发。** 格式错误的 JSON 主体会原样到达 harness 解析器，而不会被修复，因为修复会改变模型所说的内容。
- **没有真实组合测试。** 覆盖由单元测试加进程内代理测试组成；面向产品可见插件所要求的、由 Loader 驱动的 `cordis.yml` 组合测试尚未编写。
- **连接器接入止步于文档。** 条目会被校验与规范化，但把它们写入运行中 MCP 管理器的设置，延期到连接器管理界面完成。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
