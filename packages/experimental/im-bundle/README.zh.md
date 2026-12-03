---
description: "插件页中可选的 IM 卡片与桥接：Telegram 连接、发送者批准与按聊天的会话。"
kind: "package-bundle"
---

# IM 桥接

[English](README.md) | 中文

## 概述

组合包插入 IM 桥接 Host 服务及其「插件」页卡片。卡片列出八个消息平台，连接 Telegram，显示传输状态，让所有者批准可以与该桥交谈的人，并编辑会话工作目录。每个外部聊天对应一个 harness 会话，该会话在 IM 工作目录内以 `workspace-write` 权限预设无人值守地运行。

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

在「插件」页启用 **消息平台（IM）** 并打开其卡片。**连接** 会要求平台凭据：Telegram 与 Discord 的机器人令牌、Slack 的应用令牌与机器人令牌、QQ 的应用 ID 与客户端密钥、钉钉的客户端 ID 与客户端密钥、飞书/Lark 的域名与应用 ID/应用密钥、企业微信的机器人 ID 与密钥。微信不需要填写字段：**连接** 会显示用于扫描的二维码。陌生发送者会显示为请求；**批准** 允许该用户交谈，**拒绝** 移除请求。工作目录字段更改 IM 会话拥有的目录；默认是 `<dsh home>/im/workspace`。

<a id="understand-the-implementation"></a>
## 理解实现

补丁插入 Host 桥接行与插件页卡片行。卡片与 `ctx.remote.im` 通信；Host 服务拥有存储域、Telegram 适配器、会话控制器调用与凭据库引用。启用组合包是唯一的组合变更；基础配置文件提供桥注入的所有服务。

<a id="further-exploration"></a>
## 进一步探索

- [Host 桥接包](../im/README.zh.md)：服务、适配器与持久状态。
- [卡片包](../client-ui-im/README.zh.md)：插件页行为。
- [IM 桥接子系统页](../../../docs/subsystems/im.zh.md)：服务词汇。

<a id="model-experience"></a>
## 模型体验

间接影响，通过它创建的 IM 会话：聊天消息成为普通用户提示，助手的最终回复返回该聊天。

#### KV Cache effect

无直接影响；每个 IM 聊天有自己的会话与提示历史。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **全部八个平台**——Telegram、Discord、Slack、QQ、钉钉、飞书/Lark、企业微信与微信均可连接；微信通过扫描卡片二维码登录。
- **仅文本**——此版本不转发附件。
- **无 OAuth 或二维码登录**——需要静态凭据之外登录方式的平台等待后续任务。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

None.

</details>
