---
description: "Plugins-page card listing browser action grants and adding or revoking them."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-browser-use

English | [中文](README.zh.md)

## Summary

The browser bundle's Plugins-page card. It lists the site-scoped browser action grants, shows each site, its actions, and its expiry, and provides a form to add a grant and a button to revoke one. The card never decides a browser call itself: the Host permission store owns validation and the runtime guard asks for one-shot approval when no grant matches.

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

Enable the **Browser control** bundle and open its card. The grant list is empty until an owner adds one. Enter a site (`*`, `example.com`, or `*.example.com`), choose one or more actions (page actions, uploads, downloads, scripts), choose an expiry (1 hour, today, 7 days, or forever), and press **Add**. Each row has a **Revoke** button.

<a id="understand-the-implementation"></a>
## Understand the implementation

The card is one snapshot-store controller over the `browserPermissions` Remote. It reads the grant list, keeps only the unsubmitted form in component state, computes an absolute `until` from the chosen term, and applies every add or revoke through the Remote before refreshing. `mountBrowserPermissionsCard` registers the dictionaries, self-mounts the generated Remote contribution, and registers the card under the browser package key.

<a id="further-exploration"></a>
## Further Exploration

- [Permission store](../browser-use-permissions/README.md) for validation and matching.
- [Browser bundle](../browser-use-bundle/README.md) for the composition that mounts this card.
- [Browser use subsystem page](../../../docs/subsystems/browser-use.md) for the guard.

## Model Experience

None, as the card reads and edits grants without contributing prompt text.

#### KV Cache effect

No direct effect; the card makes no model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No per-page target list** — the card shows the grant store, not which pages a Session currently has open.
- **No audit history** — only active grants are listed; a revoked grant and the calls it allowed are not shown.
- **Terms are fixed** — 1 hour, today, 7 days, and forever cover the product choices; a custom date needs a new card field.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`mountBrowserPermissionsCard` registers the dictionaries, self-mounts the generated Remote contribution, and registers the card on `plugins.bundle.config` under `@deepseek-ai/dsh-browser-use-bundle`.
</details>
