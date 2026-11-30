---
description: "插件页上的 MCP 连接器卡片：服务器列表、实时状态、重启、检查与启用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-connectors

[English](README.md) | 中文

## 概述

插件页上的连接器卡片。它提供带搜索与分类筛选的 MCP 服务目录，列出 Host 管理的所有 MCP 服务器及其传输方式和实时状态，并支持连接、添加、删除、重启、检查与启用。OAuth 条目通过 OAuth 包的 Remote 登录。它通过管理器的设置表单写入；环境变量与请求头只渲染名称。连接器组合包负责把卡片挂到其插件页。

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

卡片属于[连接器组合包](../connectors-bundle/README.zh.md)：启用该组合包并打开它在 **插件** 中的页面。卡片读取管理器的 `watch` 流与 `mcp-manager` 设置文档。

卡片在已配置服务器上方显示连接器目录。搜索匹配名称、id 与描述；分类标签筛选单个分类；**推荐** 列出 GitHub、Notion、Linear、Figma 与 Slack；每个分类预览三条并提供 **显示全部**；**自定义** 打开添加表单。对无需登录的条目，**连接** 写入一个 `streamable-http` 服务器。需要密钥的条目会先询问密钥，通过 `remote.credentials.set` 保存，并只在 URL 或请求头中写入 `${credential:名称}` 引用。OAuth 条目会开始登录，并自动打开浏览器授权页或设备确认页；登录后提供 **断开连接**。需要单独 OAuth 应用的提供方会显示 **需要先设置应用**、提供方设置链接、适用时的回调 URI，并且只在提供方要求机密客户端时显示 Client ID 与 Client Secret 字段。授权与真实令牌由 OAuth Host 持有。

每行显示服务器名称、传输方式与实时状态。**已连接** 表示管理器报告健康的 MCP 连接并显示已注册工具数量；已配置但禁用、等待中或失败的条目显示 **已配置** 及实际状态。**重启** 按当前条目重建一个服务器，**检查** 连接一次、列出公开的工具后关闭，不影响正在运行的实例。**启用** 开关写入设置文档的 `servers.<name>.enabled`；关闭会卸载实例但保留条目。

**添加** 打开一个表单：唯一名称，以及 stdio 字段（命令、每行一个参数、`KEY=VALUE` 环境变量、工作目录）或 streamable-http 字段（URL、`Name: value` 请求头）。密钥写成 `${credential:名称}` 引用。名称无效或重复、缺少命令或 URL 时，表单在写入前拒绝；Host 拒绝写入时保留草稿。

**删除** 只移除用户层添加的条目。由 profile 组合的服务器标为 **继承**，只能关闭。密钥值从不渲染：环境变量与请求头只显示名称。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节</summary>

[`mount.ts`](src/client/mount.ts) 注册卡片的字典与以组合包名为 key 的 `plugins.bundle.config` 条目，然后把管理器的设置表单与 Remote 调用交给 [`ConnectorsCardController`](src/client/connectors-card-controller.ts)。控制器拥有状态流、行内动作与写入；[`ConnectorsCard`](src/client/ConnectorsCard.tsx) 渲染其快照。不新增 MCP 管理器方法：卡片只通过 `ctx.configForms.get('mcp-manager')` 写入。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [连接器组合包](../connectors-bundle/README.zh.md)
- [MCP 管理器](../../mcp/mcp-manager/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为卡片只读取服务器状态并写入一个设置字段，不贡献模型上下文。

#### KV Cache 影响

没有直接影响；服务器的工具目录变化时，请求前缀影响由 MCP 管理器拥有。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **每次连接或保存一个条目**——目录创建服务器条目；编辑已有条目仍在设置文档中进行。
- **命令与凭据只写一次**——卡片会添加和删除条目，但从不编辑已有命令、URL 或凭据模板。
- **OAuth 登录需要 OAuth 包**——卡片打开其登录页并轮询；没有该包时每个 OAuth 条目保留“即将推出”提示。
- **插件注册的服务器只读**——插件在其生命周期内贡献该条目，因此卡片既不显示开关也不显示删除按钮。
- **继承条目不可删除**——profile 组合的服务器只能关闭；删除权属于用户层。
- **密钥只显示名称**——环境变量与请求头值在 Host 解析，从不进入浏览器。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
