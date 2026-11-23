# IM 桥接

[English](im.md) | 中文

## Summary

IM 桥接把外部消息聊天转换为普通 harness 会话。Host 服务 `ctx.im` 拥有持久连接记录、活动平台传输、所有者批准的发送者、每个外部聊天一个会话，以及严格的按聊天提示队列。每个 IM 会话都在桥工作目录内以 `workspace-write` 权限预设运行，因此无人值守的回合只留在该目录。包参考负责平台列表与卡片行为；本页负责服务词汇。

## Table of Contents

- [词汇](#vocabulary)
- [连接与凭据](#connections-and-credentials)
- [发送者与聊天绑定](#senders-and-chat-binding)
- [回合传输](#turn-transport)
- [持久化](#persistence)
- [限制](#limits)

-----

<a id="vocabulary"></a>
## 词汇

| 类型 | 含义 |
|---|---|
| `ImPlatformId` | 一个消息平台标识；列出的八个平台都带有适配器。 |
| `ImQrCode` | 微信等待所有者扫码时卡片显示的登录码（`image` 与 `expiresAt`）。 |
| `ImPlatformInfo` | 卡片列出的平台、其必需的 `ImFieldSpec` 凭据，以及此构建是否移植。 |
| `ImConnectionView` | 一个已配置连接：状态（`off`、`connecting`、`ready`、`reconnecting`、`error`）、账号、错误文本、待处理与已批准的 `ImSenderView` 行。 |
| `ImStatus` | 完整卡片快照：平台、连接与会话工作目录。 |
| `ImConnectRequest` | 平台标识与提交的字段值；密钥字段写入凭据库且从不返回。 |
| `ImConnectOutcome` | 凭据所属账号，或失败文本。 |
| `ImDecideSenderRequest` | 平台、平台发送者 id，以及所有者的批准或拒绝决定。 |
| `ImWorkspaceRequest` | 新的会话工作目录（绝对路径），或空字符串恢复默认。 |

<a id="connections-and-credentials"></a>
## 连接与凭据

`connect` 在启动传输前通过平台适配器验证提交的字段。非密钥字段保留在连接记录中；每个密钥字段以凭据引用 `IM_<PLATFORM>_<FIELD>` 保存，并在之后重连时读回。只有提供方接受凭据后连接才会启动，因此卡片不会显示从未有效过的连接。

适配器覆盖 Telegram（长轮询）、Discord（Gateway WebSocket 与 REST）、Slack（Socket Mode 与 Web API）、QQ（网关与被动回复）、钉钉（stream 模式）、飞书/Lark（protobuf 长连接与 REST 回复）、企业微信（`ws` 网关订阅）与微信（扫码登录后长轮询）。适配器接缝通过 `onQr` 上报二维码、通过 `onAccount` 上报登录账号；桥在适配器清除二维码或报告就绪传输前，把二维码暴露在连接视图上。

`disconnect` 停止轮询并遗忘连接记录；已批准的发送者仍保留，重连时无需再次询问。Host 重启后，`autoConnect` 会启动每个密钥仍可解析的已保存连接。

<a id="senders-and-chat-binding"></a>
## 发送者与聊天绑定

陌生私聊发送者，或提到机器人的群消息，会成为待处理的发送者请求。只有已批准的发送者才能进入回合；卡片通过 `decideSender` 应用所有者的决定。群组中适配器只传递提及，并在文本中去除机器人提及。

每个 `${platform}:${account}:${chatId}` 聊天绑定一个确定性的 `im-<hash>` 会话。首条消息在配置的工作目录中创建会话、应用 `workspace-write` 权限预设并记录绑定；后续消息复用该会话并带独占的助手输出游标。

<a id="turn-transport"></a>
## 回合传输

消息以 `mode: 'queue'` 和新的 `im:<platform>:<uuid>` 请求 id 进入聊天的串行队列。桥等待会话，在回合空闲时发送最新助手文本，在等待批准时发送聊天提示而不是模型文本，并在超时后继续等待。`/stop` 立即取消活动回合并抑制该回合的延迟回复。

<a id="persistence"></a>
## 持久化

服务打开 `im` 存储域，包含四张表——`connections`、`senders`、`chats`、`cursors`——以及一个保存会话工作目录的全局槽。适配器轮询游标保存在 `cursors` 中，使重启后的传输从上一次处理的更新继续。

<a id="limits"></a>
## 限制

仅移植文本消息。每个平台同一时间只有一个连接。需要聊天之外用户确认的会话会停止回合，聊天会收到确认提示；桥绝不会放宽其权限预设。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxim--imbridgeservice"></a>

### `ctx.im` — `ImBridgeService`

IM bridge service backing the generated `ctx.remote.im` namespace.

```ts cordis-catalog
/**
 * Report the card snapshot.
 * @returns platforms, connections, sender decisions, and the workspace.
 */
@Remote async status(): Promise<ImStatus>

/**
 * Validate, store, and start one platform connection.
 * @param request - platform and submitted fields.
 * @returns the account or the failure text.
 */
@Remote async connect(request: ImConnectRequest): Promise<ImConnectOutcome>

/**
 * Stop and forget one platform connection.
 * @param platform - platform identity.
 */
@Remote async disconnect(platform: ImPlatformId): Promise<void>

/**
 * Approve or reject one sender.
 * @param request - platform, sender, and decision.
 */
@Remote async decideSender(request: ImDecideSenderRequest): Promise<void>

/**
 * Persist the Session workspace the bridge creates IM Sessions in.
 * @param request - absolute directory, or '' to restore the default.
 * @returns whether the value was accepted.
 */
@Remote async setWorkspace(request: ImWorkspaceRequest): Promise<ImWorkspaceOutcome>
```

Source: [`packages/experimental/im/src/index.ts`](../../packages/experimental/im/src/index.ts)
<!-- END GENERATED cordis-surface -->
