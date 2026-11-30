# Agent Note: OAuth MCP 连接器通过本地令牌网关登录

Status: implemented

[English](2026-11-20-mcp-oauth-signin.md) | 中文

## Problem

使用 OAuth 保护的 MCP 服务器需要浏览器或设备登录、持久令牌以及刷新路径。MCP 客户端的 Streamable HTTP 传输只发送静态请求头，而连接器卡片不能把真实访问令牌写入设置文档或暴露给页面。

## Decision

`@deepseek-ai/dsh-mcp-oauth` 负责发现、客户端选择、PKCE 浏览器登录、GitHub device flow 与令牌刷新。它使用 MCP SDK 的受保护资源与授权服务器发现以及 RFC 7591 动态注册，按授权服务器声明的方式选择 `none`、`client_secret_post` 或 `client_secret_basic`，浏览器 PKCE 要求声明支持 S256，并且刻意不携带 client-metadata 文档、DS Bot client id 或 `dsbot.app` 关联。

一次成功登录成为凭据库中 `mcp-oauth` scope 下的一条 `grant` 记录：令牌，以及后续刷新所需的令牌端点、resource、scope、客户端身份与选定的令牌端点认证方式。登录后的服务器以运行时注册的形式贡献给管理器，指向本地令牌网关。网关校验每进程 nonce、替换当前访问令牌、在上游 401 后刷新一次并流式返回答案。因此插件重启会结束注册，而授权仍保存；下次登录即可从授权恢复，无需浏览器。

连接器卡片挂载该包生成的 Remote 贡献，并为每个连接器运行一次由 Host 拥有的尝试：尝试会自动打开浏览器授权页或设备确认页，保留登录链接作为后备，并报告可取消的准备状态。拒绝动态注册的提供方会显示其设置链接、回调 URI 与 Client ID，仅在要求机密客户端时才显示 Client Secret；缺少授权元数据时报告不支持的 OAuth。卡片轮询 `status`，行状态按管理器的连接状态而非 OAuth 结果标记，并且从不接收令牌：断开连接会移除管理器注册与授权。

## Alternatives considered

**在 MCP 传输中提供 `authProvider`。** 这会让传输为所有消费者负责刷新、重试与令牌生命周期，管理器仍需保存密封的客户端信息。网关把该行为留在拥有登录的包内，传输保持静态请求头。

**通过设置文档写入 `servers.<id>`。** 这会把网关地址与密钥形态持久化并跨重启保留，还会与设置表单竞争。运行时注册的条目生命周期完全由服务它的进程拥有，不会超出该进程。

**client-metadata 文档（CIMD）。** 它把 harness 绑定到某个托管客户端身份与外部托管文档。发现、已保存客户端、动态注册与读者提供的 client id 已能覆盖目录而无需它。

## Consequences

登录后的服务器在 Host 重启后消失，直到一次登录从已保存授权恢复；卡片会报告该状态。device flow 仅支持 GitHub，其他仅提供 device flow 的服务器需要先加入其端点。网关必须绑定回环地址，因此管理器与 OAuth 包运行在同一 Host 进程。
