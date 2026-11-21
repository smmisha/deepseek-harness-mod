---
description: "启用可选浏览器控制：通过 Chrome DevTools MCP provider 为每个 Session 打开一个 Chrome 窗口。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-browser-use-bundle

[English](README.md) | 中文

## 概述

在「插件」页启用浏览器控制。组合包把 browser-use 的 provider 槽位接到固定版本的 Chrome DevTools MCP provider 上，让每个 Session 打开 Chrome 并操作页面：跳转、点击、输入文本、读取快照，以及查看控制台与网络。它默认关闭，出现在「实验性插件」列表；启用后每个 Session 启动一个可见的 Chrome 窗口，系统中必须已安装 Google Chrome。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 Web 或 Desktop 中打开 **插件**，进入 **实验性插件 → 更多**，启用 **浏览器控制**。启用后的组合包也会出现在插件主列表。开关把组合包选择写入 profile 的 `package.json`；关闭时移除 provider 行，并从活动 Session 收回浏览器工具。

Session 中第一次调用浏览器工具时启动一个可见的 Chrome 窗口；Session 关闭时关闭该浏览器。组合包要求 Host 已安装 Google Chrome；它不下载浏览器，也不会改用其他引擎——固定版本的 `chrome-devtools-mcp` 服务器随安装一起提供。

provider 从 profile 层读取配置。默认值不合适时在 `cordis.patch.yml` 中覆盖：`headless: true` 不显示窗口，`executablePath` 指定另一份 Chrome 可执行文件，`mode: attach` 配 `endpoint` 连接单独启动的浏览器。详见[浏览器控制说明](docs/DETAIL.md)。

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

[`cordis.patch.yml`](cordis.patch.yml) 把 `browser-use` provider 注册表和 Chrome DevTools provider 插入 profile。注册表只接纳一个 provider，组合包指定 Chrome DevTools 那个。每个 Session 的浏览器进程、工具注册与释放属于[provider](../browser-use-chrome-devtools-mcp/README.zh.md)与共享的[runtime](../browser-use-runtime/README.zh.md)；配置 schema 就是该 provider 的 `Config`。后续 profile patch 可以覆盖这一行的设置。关闭组合包会移除插入的行及其注册的工具。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Provider](../browser-use-chrome-devtools-mcp/README.zh.md)
- [Session 浏览器 runtime](../browser-use-runtime/README.zh.md)
- [Browser-use 注册表](../../browser-use/browser-use/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 每个活动 Session 的浏览器工具

#### 模型看到什么

组合包启用期间，每个活动 Session 都会收到 Chrome DevTools MCP provider 的浏览器工具目录，工具名形如 `mcp__chrome-devtools-mcp__<tool>`，包含其 schema 与指引。关闭组合包即收回这些工具；工具名称、schema 与结果由[provider](../browser-use-chrome-devtools-mcp/README.zh.md)和 [MCP client](../../mcp/mcp-client/README.zh.md) 拥有。

#### Token 影响

启用会给活动 Session 的每个请求加上 provider 的工具 schema 与指引；关闭则移除。浏览器结果与页面快照只作为工具结果进入对话，其大小由 provider 说明。

#### KV Cache 影响

工具目录与指引属于请求前缀，因此启用或关闭组合包会改变该 Session 之后请求的缓存标识。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **必须已安装 Chrome**——组合包携带的是 MCP 服务器，不是浏览器。没有 Google Chrome 的 Host 无法启动它，也不会改用其他引擎。
- **每个启用的 Session 一个浏览器**——每个启用的 Session 在第一次运行浏览器工具时启动自己的 Chrome 窗口。跨 Session 复用需要 `mode: attach` 连接外部启动的浏览器。
- **默认显示窗口**——随附层以 `headless: false` 启动 Chrome；不需要窗口时在 profile 中设 `headless: true`。
- **工具不经按站点批准**——站点与动作边界属于单独的浏览器权限工作；本组合包只负责组合 provider。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
