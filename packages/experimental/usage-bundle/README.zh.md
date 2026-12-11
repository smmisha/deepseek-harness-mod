---
description: "启用「用量」设置页：按天和按模型的 token 统计、滚动预算，以及 DeepSeek 余额。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-usage-bundle

[English](README.md) | 中文

## 概述

在设置中启用「用量」部分。组合包挂载 token 用量插件，读取磁盘上已有的 Session 日志，提供按天和按模型的 token 统计、可选的 5 小时/每周/每月滚动预算，以及 DeepSeek 账户余额。它默认关闭，出现在「实验性插件」列表。预算只警告，从不阻止请求。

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

在 Web 或 Desktop 中打开 **插件**，进入 **实验性插件 → 更多**，启用 **Token 用量**。启用后的组合包也会出现在插件主列表；关闭后只回到实验性插件列表。

插件加载期间，设置中显示 **用量** 部分。首次打开会读取已有的 Session 日志，因此无需重启就能看到历史用量。DeepSeek 余额使用 DeepSeek 路由已有的 `DEEPSEEK_API_KEY`；其他提供方不提供余额 API，只显示用量。预算可选并在页面上编辑：达到 80% 时进度条变黄，达到 100% 时变红，每跨过一个阈值提示一次。请求从不被阻止。

组合包以插件默认值插入 `usage` 行，因此无需配置。profile 可以覆盖该行，改用其他账本文件、余额凭据或 base URL。所有数字都从日志估算，而不是取自提供方账单。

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

[`cordis.patch.yml`](cordis.patch.yml) 插入 `usage` 行挂载 `@deepseek-ai/dsh-usage` 及其默认值；插件拥有账本、余额读取、设置页及其生命周期。后续 profile patch 可以覆盖该行的 `config`。关闭组合包会移除该行与页面。「用量」页是包的 Client 半侧；Host 服务是 [`@deepseek-ai/dsh-usage`](../usage/README.zh.md)。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[Token 用量](../usage/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为「用量」页读取 Session 日志与账户余额，不贡献提示或工具内容。

#### KV Cache 影响

没有直接影响；组合包不添加请求内容。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **预算只警告、从不阻止**——提供方预算无法阻止请求，只改变进度条颜色并在每跨过一个阈值时提示一次。
- **余额需要 DeepSeek 凭据**——其他提供方不提供余额 API，只显示用量。
- **数字是估算**——页面汇总 Session 日志而非提供方账单；重试、缓存计量与提供方侧取整可能不同。
- **只有设置页**——该部分只出现在 Web 和 Desktop；CLI 与无界面 profile 没有页面，但插件行仍可加载。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

None.

</details>
