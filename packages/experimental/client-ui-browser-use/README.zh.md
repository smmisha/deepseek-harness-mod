---
description: "插件页中列出浏览器操作授权并可添加或撤销的卡片。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-browser-use

[English](README.md) | 中文

## Summary

浏览器组合包在「插件」页的卡片。它列出按站点的浏览器操作授权，显示站点、操作与有效期，并提供添加授权的表单与撤销按钮。卡片本身不裁决浏览器调用：Host 权限存储负责校验，runtime 守卫在没有匹配授权时请求一次性批准。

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

启用 **浏览器控制** 组合包并打开其卡片。所有者添加前授权列表为空。输入站点（`*`、`example.com` 或 `*.example.com`），选择一个或多个操作（页面操作、上传、下载、脚本），选择有效期（1 小时、今天、7 天或永久），然后按 **添加**。每行都有 **撤销** 按钮。

<a id="understand-the-implementation"></a>
## 理解实现

卡片是一个基于 `browserPermissions` Remote 的快照存储控制器。它读取授权列表，只在组件状态中保留未提交的表单，根据所选期限计算绝对 `until`，并在每次添加或撤销后通过 Remote 调用刷新。`mountBrowserPermissionsCard` 注册字典、自挂载生成的 Remote 贡献，并在浏览器组合包键下注册卡片。

<a id="further-exploration"></a>
## 进一步探索

- [权限存储](../browser-use-permissions/README.zh.md)：校验与匹配。
- [浏览器组合包](../browser-use-bundle/README.zh.md)：挂载此卡片的组合。
- [浏览器使用子系统页](../../../docs/subsystems/browser-use.zh.md)：守卫。

<a id="model-experience"></a>
## 模型体验

无直接影响；卡片只读取与编辑授权，不贡献提示文本。

#### KV Cache effect

无直接影响；卡片不发起模型请求。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **没有逐页目标列表**——卡片显示授权存储，而不是某个 Session 当前打开的页面。
- **没有审计历史**——只列出有效授权；被撤销的授权及其允许过的调用不可见。
- **期限固定**——1 小时、今天、7 天与永久覆盖产品选择；自定义日期需要新的卡片字段。

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>维护者细节——点击展开</summary>

`mountBrowserPermissionsCard` 注册字典、自挂载生成的 Remote 贡献，并在 `@deepseek-ai/dsh-browser-use-bundle` 键下的 `plugins.bundle.config` 注册卡片。
</details>
