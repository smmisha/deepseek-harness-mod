---
description: "为 MCP 连接器提供 OAuth 登录：本地回调、持久授权与本地令牌网关。"
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-oauth

[English](README.md) | 中文

## 概述

`mcpOAuth` Remote 为受 OAuth 保护的 MCP 服务器执行登录。它发现授权服务器、注册客户端、在浏览器中执行 PKCE（或 GitHub device flow），把授权保存在凭据库，并通过本地令牌网关把登录后的服务器贡献给 MCP 管理器。启用连接器组合包时，连接器卡片会挂载本包生成的 `/remote` 贡献。

## 目录

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与 MCP 管理器和可写凭据提供方一起组合。唯一配置是 `callbackPort`（0 表示自动选择）、`gatewayPort`（0 表示自动选择）、`signInTimeoutMs` 与 `requestTimeoutMs`。

`signIn({ id, name, url, scopes?, clientId?, device? })` 返回 `connected`、附带授权 URL 的 `browser`、附带用户码的 `device`、需要客户端 id 的 `needs-client`，或带原因的 `rejected`。已保存且令牌仍可用的授权会在无需浏览器的情况下恢复管理器条目。`status(id)` 返回 `idle`、`pending`、`connected` 或 `error`；卡片在浏览器或 device 尝试期间轮询它。`cancel(id)` 停止本次尝试且不触碰已保存的授权。`signOut(id)` 撤下管理器条目并删除授权。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节——点击展开</summary>

发现流程会探测 MCP 端点、读取 `WWW-Authenticate` 挑战，然后读取受保护资源与授权服务器的元数据文档；也接受在 MCP 源上发布授权服务器的旧式服务器。优先使用读者提供或此前保存的 client id，否则使用 RFC 7591 动态注册；注册被拒或没有注册端点时返回 `needs-client`，卡片随后询问读者自行注册的客户端 id。本包从不自称 DS Bot：没有 client-metadata 文档、没有固定的 DS Bot client id，也没有 `dsbot.app` 地址。

浏览器流程在 `127.0.0.1` 上绑定本地监听器、生成 S256 PKCE verifier，并用授权码交换令牌。GitHub device flow 向 GitHub 的 device 端点提交并在读者确认代码前轮询。两种流程都映射为凭据库中的一条 `grant` 记录，拥有者 scope 为 `mcp-oauth`，包含后续刷新所需的令牌端点、resource、scope、客户端身份与过期时间。

真实访问令牌从不进入管理器的服务器条目。登录会启动一个监听 `127.0.0.1:<gatewayPort>` 的网关，把 `servers.<id>` 作为运行时注册指向 `http://127.0.0.1:<端口>/c/<id>` 并附带每进程 nonce；网关替换令牌、在上游 401 时刷新一次并流式返回答案。注册随插件退出而消失，退出登录会连同授权一起删除。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[MCP 子系统](../../../docs/subsystems/mcp.zh.md) 与 [凭据子系统](../../../docs/subsystems/credentials.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

间接影响，通过 MCP 管理器及其贡献的服务器，登录连接器的工具进入后续模型请求。

#### KV Cache effect

无直接影响；本包不添加提示文本。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **device flow 仅支持 GitHub**——其他授权服务器必须发布浏览器元数据；通用 RFC 8628 端点尚未发现。
- **单进程网关**——贡献的条目指向本进程的网关；重启 Host 会结束已登录条目，需要重新登录（令牌仍保存，因此再次登录无需浏览器即可恢复条目）。
- **动态客户端不跨 profile 持久化**——客户端身份保存在授权内，因此跟随授权而不是服务器 URL。
- **上游仅允许明文回环**——非回环 MCP 端点必须使用 `https`。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

None.

</details>
