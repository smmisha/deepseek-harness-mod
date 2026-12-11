---
description: "将免费 DeepSeek 网页聊天启用为本地 OpenAI 兼容路由，带会话记忆与工具桥。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-freechat-bundle

[English](README.md) | 中文

## 概述

在「插件」页启用免费网页聊天。组合包挂载免费聊天桥，并在它启动的本地代理之上声明一个 `openai-completions` 提供方路由。每个 Session 通过桌面端内嵌的 Chat 标签页，或其他部署中的 Chrome 标签页，与已登录的 DeepSeek 网页聊天对话；桥负责会话记忆、网页会话轮换，并把页面输出的文本工具调用还原为原生工具调用。它默认关闭，出现在「实验性插件」列表。使用需要已登录的 DeepSeek 网页账号以及 `FREECHAT_TOKEN`；桌面端不需要额外的 Chrome。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 Web 或 Desktop 中打开 **插件**，进入 **实验性插件 → 更多**，启用 **免费网页聊天**。启用后的组合包也会出现在插件主列表；关闭后只回到实验性插件列表。

在桌面端，打开 **Chat** 标签页并在 `https://chat.deepseek.com/` 登录；桥会驱动这个内嵌标签页，无需单独的 Chrome 窗口。其他部署中，用 `--remote-debugging-port=9222` 启动 Chrome 并在其中登录。在环境或 `.env` 中把 `FREECHAT_TOKEN` 设为代理 token：随附配置从该变量读取值，OpenAI 客户端把它作为 bearer token 发送。代理监听 `127.0.0.1:8788`；路由以 **Free web chat** 出现在模型选择器中，包含 `deepseek-web-chat` 与 `deepseek-web-reasoner`。

桥在 `.freechat` 下保存每个会话的记忆，并从 `mcp.servers.json` 读取 MCP 连接器。profile 可以覆盖任一插入行，改用其他端口、存储目录、连接器文件或浏览器端点。如果 profile 已经自己插入 `freechat` 行，启用组合包前必须把该行改成带相同 `config` 的覆盖，否则两层会声明同一个 id。

源码与开发构建通过同一开关运行：

```sh
pnpm run build
pnpm dsh web
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节</summary>

[`cordis.patch.yml`](cordis.patch.yml) 插入两行：`freechat` 挂载 [`@deepseek-ai/dsh-freechat`](../freechat/README.zh.md)，由它拥有本地代理、持久会话记忆、轮换规划与工具桥；`llm-pi-ai-free-web` 挂载 [`@deepseek-ai/dsh-llm-pi-ai`](../../llm/llm-pi-ai/README.zh.md)，声明名为 `free-web` 的 `openai-completions` 提供方。后续 profile patch 可以覆盖任一行的 `config`。关闭组合包会移除两行、停止代理并收回路由。随附取值依照包内的 `cordis.patch.example.yml`。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [免费网页聊天桥](../freechat/README.zh.md)
- [OpenAI 兼容提供方](../../llm/llm-pi-ai/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

间接影响，通过免费网页聊天桥及其提供方路由，它们拥有请求内容、工具渲染与结果。

#### KV Cache 影响

路由把提供方与模型条目加入请求前缀，桥加入自身指引；启用或关闭组合包会改变该 Session 之后请求的缓存标识。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **需要 DeepSeek 网页账号**——桥驱动站点自己的已登录页面，没有匿名模式。
- **自动操作网页聊天可能导致账号受限**——DeepSeek 可能限制或封禁用于此桥的网页账号。插件页会显示该警告；只有在接受该风险时才启用。
- **桌面端内嵌 Chat 标签页**——在其中登录一次即可；其他部署必须用 `--remote-debugging-port=9222` 启动 Chrome 并登录 `https://chat.deepseek.com/`。
- **代理 token 来自环境**——`FREECHAT_TOKEN` 必须与 `server.token` 一致；其他 bearer token 会收到 `401`。
- **工具调用是尽力而为**——免费页面无法发出 `tool_calls`，因此提供的 schema 会渲染进提示，并从文本块还原；格式错误的块会变成失败的工具结果，而不是原生调用。
- **一次只有一个会话**——网页聊天一次只保留一个会话，因此轮换会重放压缩后的前导；重放尾部放不下的长会话细节会丢失。
- **profile 行不会自动转换**——已存在的 profile `insert`（`id: freechat`）必须在启用组合包前改成覆盖。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
