---
description: "在「插件」页启用 MCP 连接器卡片：服务器列表、状态、重启、检查与启用。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-connectors-bundle

[English](README.md) | 中文

## 概述

在「插件」页启用 **连接器（MCP）**。卡片提供带搜索与分类筛选的 MCP 服务目录，列出 Host 管理的所有 MCP 服务器及其传输方式和实时状态，并支持连接、添加、删除、重启、检查与启用。OAuth 连接器通过组合包自带的 OAuth 包登录。它通过管理器的设置表单写入；密钥值只显示名称。MCP 管理器已随 Web 与 Desktop 提供，因此组合包只增加卡片及其登录服务。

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

打开卡片浏览目录与被管理的服务器。搜索匹配名称、id 与描述；分类标签筛选单个分类；**推荐** 列出 GitHub、Notion、Linear、Figma 与 Slack；每个分类预览三条并提供 **显示全部**。对无需登录的条目，**连接** 写入一个服务器；需要密钥的条目会先询问密钥、存入凭据库，并只保留 `${credential:名称}` 引用。

OAuth 条目会开始登录，并自动打开浏览器授权页或设备确认页。登录服务发现授权服务器，在服务器允许时自动注册客户端，不允许时询问 client id。需要单独 OAuth 应用的提供方会显示设置链接、适用时的回调 URI，并且只在机密客户端需要时显示 Client Secret。授权保存在凭据库；管理器条目指向本地令牌网关，因此访问令牌从不进入设置文档。Host 重启后条目需要再次登录一次，此时会从已保存的授权恢复，无需浏览器。

**已连接** 显示已注册的工具数量；**已禁用** 条目保留配置；失败条目显示管理器的诊断信息。**重启** 按当前条目重建一个服务器，**检查** 连接一次、列出工具后关闭，不影响正在运行的实例——已禁用的条目也可以检查。

**添加** 为一个服务器打开表单：唯一名称，以及 stdio 字段（命令、每行一个参数、`KEY=VALUE` 环境变量、工作目录）或 streamable-http 字段（URL 与 `Name: value` 请求头）。密钥应写成 `${credential:名称}` 引用，而不是具体值。名称无效或重复、缺少命令或 URL 时，卡片在写入前拒绝。

**删除** 只移除用户层添加的条目；由 profile 组合的服务器标为 **继承**，只能关闭。**启用** 开关写入 `servers.<name>.enabled`。值、命令与 URL 保留在 profile 或设置文档中；卡片从不显示密钥值。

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

- **OAuth 登录支持浏览器 PKCE 与 GitHub device flow**——其他只提供 device flow 的服务器需要先把端点加入该包才能登录。
- **Host 重启会结束已登录条目**——授权仍保存在凭据库，下次登录会从授权恢复条目，无需浏览器。
- **每次连接或保存一个条目**——目录创建服务器条目；编辑已有条目仍在设置文档中进行。
- **命令与凭据在此只写一次**——卡片会添加和删除条目，但从不编辑已有命令、URL 或凭据模板。
- **插件注册的服务器只读**——插件贡献的条目在插件运行期间始终启用，因此不显示其开关与删除按钮。
- **继承条目不可删除**——profile 组合的服务器只能关闭；删除权属于用户层。
- **密钥保持不透明**——只渲染变量与请求头名称；值在 Host 发出请求时才解析。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
