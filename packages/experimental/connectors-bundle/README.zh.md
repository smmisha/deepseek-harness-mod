---
description: "在「插件」页启用 MCP 连接器卡片：服务器列表、状态、重启、检查与启用。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-connectors-bundle

[English](README.md) | 中文

## 概述

在「插件」页启用 **连接器（MCP）**。卡片列出 Host 管理的所有 MCP 服务器、其传输方式与实时状态，并提供重启、检查与启用开关。它只通过设置文档写入 `servers.<name>.enabled`；密钥值只显示名称。MCP 管理器已随 Web 与 Desktop 提供，因此组合包只增加卡片本身。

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

在 Web 或 Desktop 中打开 **插件**，进入 **实验性插件 → 更多**，启用 **连接器（MCP）**。启用后的组合包也会出现在插件主列表；关闭后只回到实验性插件列表。

打开卡片查看被管理的服务器。**已连接** 显示已注册的工具数量；**已禁用** 条目保留配置；失败条目显示管理器的诊断信息。**重启** 按当前条目重建一个服务器，**检查** 连接一次、列出工具后关闭，不影响正在运行的实例——已禁用的条目也可以检查。

**启用** 开关写入设置文档的 `servers.<name>.enabled`：关闭会卸载实例但保留条目。环境变量与请求头只渲染名称；值、命令与 URL 保留在 profile 或设置文档中。卡片从不更改命令或凭据。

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

[`cordis.patch.yml`](cordis.patch.yml) 插入卡片的客户端行 `@deepseek-ai/dsh-client-ui-connectors`。卡片通过 `ctx.remote.mcpManager.watch` 读取服务器列表与状态，通过 `restart` 与 `probe` 执行行内动作，通过 `ctx.configForms.get('mcp-manager')` 写入启用标志；行 id 就是设置命名空间。它不新增 MCP 管理器方法：配置写入保留在设置文档中，管理器从不接收浏览器发来的命令。管理器行本身属于 [`dsh-web-app`](../../bundle/web-app/README.zh.md)。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [连接器卡片](../client-ui-connectors/README.zh.md)
- [MCP 管理器](../../mcp/mcp-manager/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

间接影响，通过 MCP 管理器及其挂载的服务器，它们拥有进入模型请求的工具。

#### KV Cache 影响

卡片不改变请求内容；通过开关启用或禁用服务器，遵循管理器自身的工具目录影响。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **此版本仅列表与状态**——添加服务器、删除用户层条目与连接器目录会在同一组合包的后续改动中提供。
- **只写入启用标志**——命令、URL 与凭据保留在 profile 或设置文档中；卡片从不编辑它们。
- **插件注册的服务器只读**——插件贡献的条目在插件运行期间始终启用，因此不显示其开关。
- **密钥保持不透明**——只渲染变量与请求头名称；值在 Host 发出请求时才解析。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
