---
description: "Optional IM card and bridge on the Plugins page: Telegram connection, sender approvals, and per-chat Sessions."
kind: "package-bundle"
---

# IM bridge

English | [中文](README.zh.md)

## Summary

The bundle inserts the IM bridge Host service and its Plugins-page card. The card lists eight messenger platforms, connects Telegram, shows transport state, lets the owner approve the people who may talk to the bridge, and edits the Session workspace. Every external chat becomes one harness Session that runs unattended inside the IM workspace with the `workspace-write` permission preset.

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

Enable **Messengers (IM)** in Plugins and open its card. **Connect** asks for the platform's credentials: a bot token for Telegram and Discord, an app token plus a bot token for Slack, an app ID plus client secret for QQ, a client ID plus client secret for DingTalk, a domain plus app ID and app secret for Feishu/Lark, and a bot ID plus secret for WeCom. WeChat asks for nothing: **Connect** shows a QR code to scan. Unknown senders appear as requests; **Approve** lets that person talk and **Reject** removes the request. The workspace field changes the directory IM Sessions own; the default is `<dsh home>/im/workspace`.

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch inserts the Host bridge row and the Plugins card row. The card talks to `ctx.remote.im`; the Host service owns the storage domain, the Telegram adapter, the Session controller calls, and the credential vault references. Enabling the bundle is the only composition change; the base profile supplies every service the bridge injects.

<a id="further-exploration"></a>
## Further Exploration

- [Host bridge package](../im/README.md) for the service, adapters, and durable state.
- [Card package](../client-ui-im/README.md) for the Plugins-page behavior.
- [IM bridge subsystem page](../../../docs/subsystems/im.md) for the service vocabulary.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the IM Sessions it creates, a chat message becomes an ordinary user prompt and the assistant's final reply goes back to that chat.

#### KV Cache effect

No direct effect; each IM chat has its own Session and prompt history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **All eight platforms** — Telegram, Discord, Slack, QQ, DingTalk, Feishu/Lark, WeCom, and WeChat are connectable; WeChat signs in by scanning the card's QR code.
- **Text only** — attachments are not forwarded in this version.
- **No OAuth or QR sign-in** — a platform that needs more than a static credential waits for its later task.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
