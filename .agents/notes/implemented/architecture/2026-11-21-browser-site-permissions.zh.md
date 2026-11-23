# Agent Note: 浏览器操作按站点授权

Status: implemented

[English](2026-11-21-browser-site-permissions.md) | 中文

## Problem

浏览器 MCP 提供方暴露可改动页面的工具，却没有站点边界：Session 可以在任何能导航到的页面上点击、输入、上传、下载或运行脚本。参考实现 DS Bot 按 Bot 与站点限制这些操作，没有授权时请求所有者一次性批准，并维护有上限的授权列表。DSH 浏览器 runtime 没有对应存储，而且工具层只能看到 MCP 工具名与 JSON 参数，看不到点击背后的 DOM 元素。

## Decision

`@deepseek-ai/dsh-browser-use-permissions` 拥有一个 `ctx.browserPermissions` Remote 服务，背后是存储域。授权包含 `*`、主机名或 `*.主机名`、一个或多个操作类型（`page`、`upload`、`download`、`script` 或 `*`）以及可选到期时间；最多保存 50 条授权并清理过期授权。服务向插件卡片暴露 `list`、`grant` 与 `revoke`，并向浏览器 runtime 暴露同步的 `allows(host, kind)`。

`@deepseek-ai/dsh-browser-use-runtime` 对每次浏览器 MCP 工具调用分类。导航与读取工具始终运行，并从 `navigate_page`/`new_page` 刷新该 Session 记住的站点。`click`、`fill`、`fill_form`、`press_key` 与 `hover` 是页面操作；`upload_file` 是上传；`download_file` 是下载；`evaluate_script` 是脚本；未知浏览器工具按页面操作处理。没有匹配授权时，守卫向 `ctx.approval.request` 请求一次性决定；只有 `allowed-once` 会继续。其他结果都会让调用失败且不执行操作。没有该服务的组合保持之前的行为。

浏览器组合包插入该服务与 `@deepseek-ai/dsh-client-ui-browser-use` 卡片。卡片列出授权、按站点/操作集/期限（1 小时、今天、7 天、永久）添加并撤销授权。

## Alternatives considered

**像 DS Bot 参考实现那样按 DOM 分类。** MCP 层只收到工具参数；DOM 元素文本与表单目标留在提供方进程内。复刻参考实现需要从 MCP 服务器增加第二条 IPC 面，或提供方专用的卡片分类器，而且仍会漏掉不透明的脚本执行。

**拒绝所有改动页面的工具。** 浏览器将只能读取页面，组合包存在的功能被移除。授权加一次性批准让所有者保持控制，同时不禁止工作。

**把授权存在卡片里。** runtime 守卫必须在工具运行前同步回答，包括卡片未挂载时。带存储与同步 `allows` 方法的 Host 服务是卡片与 runtime 都能共享的唯一当前消费者。

## Consequences

授权跟随一个 Session 最近一次显式 `navigate_page`/`new_page` 的 URL；点击打开的页面会按上一次已知站点检查，直到下一次导航。仅凭工具名与参数无法可靠识别支付意图：守卫只会拒绝字符串参数包含支付详情的调用，因此不透明的页面点击仍属于调用者的页面授权范围。权限服务在 runtime 中是可选的（`ctx.get`），因此独立组合保持之前的行为且不请求站点批准。撤销授权会阻止之后的调用，但无法撤销已经施加的浏览器效果。
