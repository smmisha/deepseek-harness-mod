---
description: "插件页上的 MCP 连接器卡片：服务器列表、实时状态、重启、检查与启用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-connectors

[English](README.md) | 中文

## 概述

插件页上的连接器卡片。它列出 Host 管理的所有 MCP 服务器，显示其传输方式与实时状态，并提供重启、检查与启用开关。它只通过管理器的设置表单写入 `servers.<name>.enabled`；环境变量与请求头只渲染名称。连接器组合包负责把卡片挂到其插件页。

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

每行显示服务器名称、传输方式与实时状态。**已连接** 行显示已注册的工具数量；**已禁用** 行保留配置；失败行显示管理器的诊断信息。**重启** 按当前条目重建一个服务器，**检查** 连接一次、列出工具后关闭，不影响正在运行的实例。**启用** 开关写入设置文档的 `servers.<name>.enabled`；关闭会卸载实例但保留条目。

密钥值从不渲染：环境变量与请求头只显示名称。卡片从不更改命令、URL 或凭据——它们保留在 profile 或设置文档中。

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

- **此版本为列表与状态**——添加服务器、删除用户层条目与连接器目录会随组合包的后续改动提供。
- **只写入启用标志**——命令、URL 与凭据保留在 profile 或设置文档中。
- **插件注册的服务器只读**——插件在其生命周期内贡献该条目，因此卡片不显示其开关。
- **密钥只显示名称**——环境变量与请求头值在 Host 解析，从不进入浏览器。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
