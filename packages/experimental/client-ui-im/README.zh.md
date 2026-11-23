---
description: "插件页中管理消息平台连接、发送者批准与 IM 工作目录的卡片。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-im

[English](README.md) | 中文

## 概述

IM 桥接的「插件」页卡片。它列出八个消息平台，用凭据表单连接平台，显示每个连接的传输状态，让所有者批准或拒绝想与桥交谈的人，并编辑会话工作目录。IM 组合包把卡片挂到其插件页。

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

启用 **消息平台（IM）** 组合包并打开其卡片。尚未移植适配器的平台显示 **即将推出** 标签。**连接** 打开平台字段表单；密钥字段渲染为密码输入且从不回读。已配置连接显示账号与状态、带 **批准** 与 **拒绝** 的待处理发送者请求，以及已批准的发送者。工作目录字段更改 IM 会话拥有的目录。

<a id="understand-the-implementation"></a>
## 理解实现

卡片是一个基于 `im` Remote 的快照存储控制器。它刷新完整状态快照，只在组件状态中保留所选平台尚未提交的表单，并在每次决定后通过 Remote 调用刷新。`mountImCard` 注册字典、自挂载生成的 Remote 贡献，并在 IM 组合包键下的 `plugins.bundle.config` 注册卡片。

<a id="further-exploration"></a>
## 进一步探索

- [Host 桥接包](../im/README.zh.md)：卡片调用的服务与适配器。
- [IM 组合包](../im-bundle/README.zh.md)：插件页组合。
- [IM 桥接子系统页](../../../docs/subsystems/im.zh.md)：服务词汇。

<a id="model-experience"></a>
## 模型体验

无直接影响，卡片只读取桥状态并发送所有者决定；桥创建的会话拥有所有模型可见文本。

#### KV Cache effect

无直接影响；卡片不贡献提示文本。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **八个平台中的五个**——Telegram、Discord、Slack、QQ 与钉钉可连接；微信、飞书/Lark 与企业微信显示「即将推出」标签。
- **无附件或二维码界面**——此版本只有静态凭据表单。
- **状态通过轮询**——卡片在每次操作后以及传输报告连接中/重连中时刷新，而不是通过推送流。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

None.

</details>
