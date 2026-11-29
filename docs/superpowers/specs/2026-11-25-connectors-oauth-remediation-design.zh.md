# 连接器目录与 OAuth 修复

[English](2026-11-25-connectors-oauth-remediation-design.md) | 中文

日期：2026-11-25

状态：已批准实施

## 目标

让 MCP 连接器目录真实且可靠：在提供方允许的位置自动打开浏览器与设备登录页，并让需要自备已注册应用的提供方在手动 OAuth 配置时仍然清楚易懂。

## 审计基线

目录包含 38 个条目：31 个 OAuth、6 个无需认证，以及 1 个 API 密钥连接器。未认证的线上探测与 OAuth 元数据发现显示：22 个浏览器 OAuth 提供方带有动态注册元数据，6 个提供方要求读者自备 OAuth 应用，1 个 GitHub device flow 条目，2 个提供方的元数据要求机密 DCR 客户端，1 个提供方被 Cloudflare 从测试网络拦截。全部 6 个无需认证的端点都在无凭据的情况下返回了工具。Amap 确实需要 API 密钥。

已安装的 Desktop 构建与工作区共用同一份连接器与 OAuth 源码，因此上述发现同样适用于当前包。

## 目录变更

- 用 `https://mcp.zapier.com/api/v1/connect` 替换 Zapier 端点。
- 用 `https://mcp.cloudflare.com/mcp` 替换 Cloudflare 账户端点。
- 用 `https://lbs.amap.com/api/mcp-server/create-project-and-key` 替换 Amap 密钥创建链接。
- 移除 GitHub 的 `X-MCP-Toolsets` 请求头，因为 OAuth 路径不会转发它，且所列的 `context` 工具集已不再记录在文档中。
- 为 GitHub（`https://github.com/settings/developers`）、Figma（`https://www.figma.com/developers/apps`）、Asana（`https://app.asana.com/0/my-apps`）、Box（`https://account.box.com/developers/console`）、HubSpot（`https://app.hubspot.com/developer/console`）与 Slack（`https://api.slack.com/apps`）添加提供方设置链接。这些条目会显示本地化的“需要先设置应用”提示，但仍保留在目录与推荐中。
- 将 Context7 与 Hugging Face 保留为无需认证条目，因为线上的 MCP 初始化与工具列表在无凭据时也能成功。
- 将 Square 保留在目录中。来自单一网络的 Cloudflare 拦截并不证明该提供方在全球不可用；实际的连接失败仍会显示在连接器行中。

## OAuth 协议

在 Client 中保留带判别标签的 `McpOAuthStart` 结果，而不是把它压平成 URL 或 `undefined`。

结果联合新增 `unsupported` 变体，用于缺少授权或令牌元数据的情况。`needs-client` 变体在手动浏览器注册需要回调 URI 时携带该 URI，并携带提供方要求的令牌端点认证方式。

登录请求接受可选的客户端密钥，供手动注册的机密客户端使用。GitHub device flow 仍然只需要 Client ID。

## Host 生命周期

一次由 Host 拥有的尝试控制发现、注册、回调设置、待确认的浏览器授权与设备轮询。

- 在尝试准备阶段即可取消，并在它能够发布迟到的待确认尝试之前中止准备工作。
- 浏览器回调监听器在 `needs-client` 与带 Client ID 的继续之间保持打开，因此展示给读者的回调 URI 始终有效。
- 当连接器与 URL 仍然匹配时，继续流程复用该监听器与发现结果。
- 退出登录、取消与插件销毁都会关闭准备阶段的监听器与待确认尝试。
- 删除授权之前会中止并等待进行中的网关刷新，因此迟到的刷新无法重建已撤销的授权。
- 授权持久化期间发生的取消会恢复此前已有的授权，而不是删除它。
- 网关启动共用一次绑定操作，绝不发布端口 0，并且绑定失败后能够干净地重试。
- 回调监听器清理会关闭活动连接，并有明确的截止时间。
- Client 的世代检查会拒绝在取消、替换或销毁之后到达的迟到启动与状态结果。
- 状态轮询从不重叠，临时轮询失败会保留当前等待状态。
- 销毁会请求取消仍然打开的 Host 尝试。

## 动态客户端注册

根据提供方元数据选择 `token_endpoint_auth_method`，而不是始终请求 `none`。

- 提供方声明 `none` 时优先使用它。
- 否则在声明 `client_secret_post` 时使用它。
- 否则在声明 `client_secret_basic` 时使用它；按 RFC 8414，省略 `token_endpoint_auth_methods_supported` 时也默认使用 `client_secret_basic`。
- 显式为空的或仅含不支持项的方法列表不会回退到 `none`；此时动态注册不可用。
- 浏览器 PKCE 要求提供方声明支持 S256；省略 `code_challenge_methods_supported` 视为不支持。
- 将签发的任何客户端密钥与选定的令牌端点认证方式存入 OAuth 授权，并在授权码交换与刷新时使用它们。

只有 400、401、403、404、405 与 422 这类明确的注册拒绝才产生 `needs-client`。限流与服务器故障仍属于可重试错误。缺少授权元数据产生 `unsupported`，而不是 Client ID 提示。

## Client 行为

- 连接只执行一次登录尝试，并显示可取消的准备状态。
- 浏览器结果会自动打开授权 URL。Web 保留占位弹窗策略；Desktop 回退到直接的 HTTP(S) `window.open`，由现有 shell 策略交给系统浏览器。
- 输入 Client ID 后继续登录时，走同一条自动打开路径。
- 设备结果会自动打开确认页，并保留代码、有效期、链接与取消控件。
- 浏览器打开失败不会取消 OAuth。登录链接仍作为后备保留。
- 启动另一个连接器会先取消并等待上一个连接器的 Host 尝试，然后再替换它。
- 手动设置会显示提供方设置链接、适用时的回调 URI 与复制操作、Client ID，以及仅在提供方要求时才显示的 Client Secret。
- 通过设置配置的 OAuth 条目仍作为普通已配置服务器；只有受 OAuth 管理的运行时注册才提供断开连接。
- 错误文案区分不支持的 OAuth、临时注册失败、取消、过期与提供方拒绝。
- OAuth 完成即表示已登录。连接是否健康仅由管理器状态决定；已配置但失败或被禁用的条目不得标记为已连接。

## 测试与验证

- 目录测试固定规范 URL、设置链接、认证类型，以及已移除的 GitHub 请求头确实不存在。
- OAuth 单元测试覆盖 DCR 认证方式选择、机密客户端密钥、拒绝与 429/5xx 的区别、缺失元数据、回调复用、准备阶段取消，以及迟到结果拒绝。
- 组件测试覆盖自动打开浏览器与设备页、弹窗被拦截时的后备、继续 Client ID 流程、手动设置详情与取消状态。
- Mount 测试保留登录、状态、取消与退出登录的 envelope 覆盖。
- 真实的 Web 连接器场景验证 GitHub 能进入 Client ID 设置阶段而不挂起，并且可以取消它。
- 运行聚焦测试套件、类型检查、lint、`build:artifacts`、`build:check` 以及真实 Web 连接器 e2e。
- 构建新的未签名 Windows x64 Desktop 安装程序，并报告其路径与 SHA-256。

## 非目标

- 本次变更不引入通用的 Desktop 外链 IPC 服务。
- 不自动创建提供方 OAuth 应用。
- 不声称每个提供方都完成了真实的授权登录；线上验证仍限于未认证的协议与元数据检查。
- 不因某次网络环境下的 Cloudflare 响应就删除 Square。
