---
description: "Plugins-page card for messenger platform connections, sender approvals, and the IM workspace."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-im

English | [中文](README.zh.md)

## Summary

The Plugins-page card of the IM bridge. It lists the eight messenger platforms, connects a platform with its credential form, shows each connection's transport state, lets the owner approve or reject the people who want to talk to the bridge, and edits the Session workspace. The IM bundle mounts the card on its Plugins page.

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

Enable the **Messengers (IM)** bundle and open its card. Platforms whose adapter is not ported yet show a **Soon** tag. **Connect** opens the platform's field form; secret fields render as password inputs and are never read back. A configured connection shows its account and state, pending sender requests with **Approve** and **Reject**, and the approved senders. The workspace field changes the directory IM Sessions own.

<a id="understand-the-implementation"></a>
## Understand the implementation

The card is one snapshot-store controller over the `im` Remote. It refreshes the complete status snapshot, keeps only the selected platform's unsubmitted form in component state, and applies every decision through a Remote call before refreshing. `mountImCard` registers the dictionaries, self-mounts the generated Remote contribution, and registers the card on `plugins.bundle.config` under the IM bundle key.

<a id="further-exploration"></a>
## Further Exploration

- [Host bridge package](../im/README.md) for the service and adapters the card calls.
- [IM bundle](../im-bundle/README.md) for the Plugins-page composition.
- [IM bridge subsystem page](../../../docs/subsystems/im.md) for the service vocabulary.

<a id="model-experience"></a>
## Model Experience

None, as the card only reads bridge state and sends owner decisions; the bridge's Sessions own any model-visible text.

#### KV Cache effect

No direct effect; the card contributes no prompt text.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **All eight platforms** — every listed messenger is connectable; WeChat connects by scanning the QR code the card shows.
- **No attachment or QR upload surfaces** — credentials are static forms; only WeChat uses the in-card QR sign-in.
- **Status is polled** — the card refreshes after each action and while a transport reports connecting or reconnecting, not from a push stream.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
