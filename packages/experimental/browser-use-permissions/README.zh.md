---
description: "按站点限制浏览器操作：列出、添加与撤销允许智能体改动页面的授权。"
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-use-permissions

[English](README.md) | 中文

## Summary

`browserPermissions` Remote 最多保存 50 条按站点的浏览器操作授权，覆盖改动页面、上传或下载文件以及运行脚本的操作。每条授权包含 `*`、主机名或 `*.主机名`、一个或多个操作类型以及有效期（1 小时、今天、7 天或永久）。浏览器 runtime 在每次改动性浏览器工具调用前同步读取同一存储；导航与读取永远不需要授权。没有匹配授权时，调用会向批准应答方请求一次性决定，拒绝则调用失败且没有执行任何操作。

## Table of Contents

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与存储域一起组合。浏览器组合包会自动把它插到浏览器 runtime 与权限卡片之前。

`list()` 返回有效授权并清理过期记录。`grant({ site, kinds, until })` 校验站点、非空操作集与未来到期时间，对完全相同的授权去重，执行 50 条上限，并返回已保存授权或可操作的拒绝。`revoke(id)` 删除一条授权。仅 Host 使用的 `allows(host, kind)` 为 runtime 守卫提供判断。

<a id="understand-the-implementation"></a>
## 理解实现

`BrowserPermissionsService` 打开一个含授权表的存储域并暴露 ready promise。校验与匹配位于 `grants.ts`：主机名与 `*.主机名` 形式、操作类型并集、过期清理与 50 条上限。Remote 暴露卡片的列出、添加与撤销操作；浏览器 runtime 直接读取 `allows()`，因此调用无需等待客户端往返。

<a id="further-exploration"></a>
## 进一步探索

- [浏览器使用子系统页](../../../docs/subsystems/browser-use.zh.md)：守卫与所有权模型。
- [权限卡片](../client-ui-browser-use/README.zh.md)：插件页界面。
- [浏览器 runtime](../browser-use-runtime/README.zh.md)：按 Session 的工具生命周期。

<a id="model-experience"></a>
## 模型体验

无直接影响；存储只允许或拒绝浏览器工具调用，不贡献提示文本。

#### KV Cache effect

无直接影响；守卫在模型请求之外运行。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **操作类型由工具推导**——存储记录浏览器 runtime 的分类（`page`、`upload`、`download`、`script`），而不是某次点击的 DOM 意图。
- **到期按墙钟时间**——浏览器调用开始时仍有效的授权会允许该次调用，即使它在执行中过期。
- **没有回滚界面**——撤销授权会阻止之后的调用，但不会撤销已经施加的浏览器效果。

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>维护者细节——点击展开</summary>

runtime 通过 `ctx.get('browserPermissions')` 把服务视为可选；没有该存储的组合保持之前的浏览器行为，也不会请求站点批准。
</details>
