---
description: "把消息聊天桥接到 harness 会话：按聊天排队、发送者需所有者批准。"
kind: "package-reference"
---

# @deepseek-ai/dsh-im

[English](README.md) | 中文

## 概述

`im` Remote 把外部消息聊天连接到 harness 会话。它验证并保存平台凭据、运行每个平台传输、让所有者批准陌生发送者、把每个聊天绑定到一个会话、严格按顺序排队该聊天的消息，并把助手的最终回复发回。启用 IM 组合包时，IM 卡片会挂载本包生成的 `/remote` 贡献。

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

与会话控制器、可写凭据提供方、权限预设、Agent 注册表与存储域一起组合。`workspaceDir` 覆盖会话工作目录（默认 `<dsh home>/im/workspace`），`autoConnect` 在插件挂载时重连已保存的连接。

`status()` 返回平台列表、每个已配置连接的传输状态与发送者决定，以及当前工作目录。`connect({ platform, fields })` 用适配器验证，把密钥字段写入凭据库，启动传输并保存连接。`disconnect(platform)` 停止并遗忘它。`decideSender` 批准或拒绝一个陌生发送者。`setWorkspace` 保存卡片的工作目录选择。

<a id="understand-the-implementation"></a>
## 理解实现

`ImBridge` 拥有持久状态与每个平台一个活动传输。`connect` 通过适配器验证字段、把密钥写入凭据库、启动轮询并保存非密钥记录。每条已批准消息进入聊天的串行队列；队列一次性创建确定性的 `im-<hash>` 会话，之后每次只接纳一个 `mode: 'queue'` 提示；等待循环发送最新助手回复，对确认等待回复聊天提示，`/stop` 取消并抑制延迟回复。

<a id="further-exploration"></a>
## 进一步探索

- [IM 桥接子系统页](../../../docs/subsystems/im.zh.md)：服务词汇与持久化布局。
- [IM 组合包](../im-bundle/README.zh.md)：插件页组合。
- [权限预设](../../interaction/permission-presets/README.zh.md)：IM 会话获得的 `workspace-write` 预设。

<a id="model-experience"></a>
## 模型体验

间接影响，通过它创建的 IM 会话：聊天消息成为普通用户提示，助手的最终回复返回该聊天。

#### KV Cache effect

无直接影响；每个外部聊天保留自己的会话与提示历史。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **全部八个平台**——Telegram（长轮询）、Discord（Gateway WebSocket 与 REST）、Slack（Socket Mode 与 Web API）、QQ（网关与被动回复）、钉钉（stream 模式）、飞书/Lark（protobuf 长连接与 OpenAPI 回复）、企业微信（`ws` 网关与订阅）以及微信（扫码登录后长轮询）。
- **仅文本**——此版本忽略入站附件，也不发送平台按钮或交互卡片；企业微信与微信的媒体下载与解密暂缓。
- **回复窗口**——QQ 只在其窗口内接受被动回复，钉钉保留入站 `sessionWebhook` 20 分钟；超出窗口时适配器使用平台的 OpenAPI 发送路径（若存在）。
- **传输由 Host 进程持有**——IM 连接随 Host 停止，只有在启用 `autoConnect` 时才会在下次挂载时重连。
- **每个平台一个连接**——同一平台的第二个账号会替换第一个。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

每个 IM 会话在首次提示前都会获得 `workspace-write` 权限预设，与用户默认值无关，因此无人值守的回合只留在 IM 工作目录内。需要确认的回合会停止，聊天会收到确认提示。
</details>
