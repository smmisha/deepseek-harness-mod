---
description: "Bridge messenger chats to harness Sessions with per-chat queues and owner-approved senders."
kind: "package-reference"
---

# @deepseek-ai/dsh-im

English | [中文](README.zh.md)

## Summary

The `im` Remote connects external messenger chats to harness Sessions. It validates and stores platform credentials, runs each platform transport, asks the owner to approve unknown senders, binds one Session to every chat, queues that chat's messages strictly in order, and sends the assistant's final reply back. The IM card mounts this package's generated `/remote` contribution when the IM bundle is enabled.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Compose it beside the Session controller, a writable credential provider, the permission presets, the Agent registry, and the storage domain. `workspaceDir` overrides the Session workspace (default `<dsh home>/im/workspace`) and `autoConnect` reconnects stored connections when the plugin mounts.

`status()` returns the platform list, every configured connection with its transport state and sender decisions, and the current workspace. `connect({ platform, fields })` validates with the adapter, writes secret fields to the credential vault, starts the transport, and saves the connection. `disconnect(platform)` stops it and forgets it. `decideSender` approves or rejects one unknown sender. `setWorkspace` persists the card's workspace choice.

<a id="understand-the-implementation"></a>
## Understand the implementation

`ImBridge` owns durable state and one live transport per platform. `connect` validates fields through the adapter, writes secrets to the credential vault, starts polling, and saves the non-secret record. Each approved message enters the chat's serial queue, which creates the deterministic `im-<hash>` Session once and then admits one `mode: 'queue'` prompt at a time; the wait loop sends the newest assistant reply, answers confirmation waits with a chat notice, and `/stop` cancels and suppresses the late reply.

<a id="further-exploration"></a>
## Further Exploration

- [IM bridge subsystem page](../../../docs/subsystems/im.md) for the service vocabulary and persistence layout.
- [IM bundle](../im-bundle/README.md) for the Plugins-page composition.
- [Permission presets](../../interaction/permission-presets/README.md) for the `workspace-write` preset IM Sessions receive.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the IM Sessions it creates: a chat message becomes an ordinary user prompt and the assistant's final reply goes back to that chat.

#### KV Cache effect

No direct effect; each external chat keeps its own Session and prompt history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **All eight platforms** — Telegram (long polling), Discord (Gateway WebSocket and REST), Slack (Socket Mode and Web API), QQ (gateway and passive replies), DingTalk (stream mode), Feishu/Lark (protobuf long connection and OpenAPI replies), WeCom (`ws` gateway with subscription), and WeChat (QR sign-in, then long polling).
- **Text only** — inbound attachments are ignored and no platform buttons or interactive cards are sent; WeCom and WeChat media downloads and decryption are deferred.
- **Reply windows** — QQ accepts only passive replies inside its window and DingTalk keeps the inbound `sessionWebhook` for 20 minutes; outside those windows the adapter uses the platform's OpenAPI send path where one exists.
- **Host process owns the transport** — an IM connection stops with the Host and reconnects on the next mount only when `autoConnect` is enabled.
- **One connection per platform** — a second account of the same platform replaces the first.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

Every IM Session receives the `workspace-write` permission preset before its first prompt, independent of the user's default, so unattended turns stay inside the IM workspace. A turn that needs confirmation stops and the chat receives an approval notice.
</details>
