---
description: "Site-scoped browser action grants: list, add, and revoke approvals that let the agent change pages."
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-use-permissions

English | [中文](README.zh.md)

## Summary

The `browserPermissions` Remote stores at most 50 site-scoped grants for browser actions that change a page, upload or download files, or run scripts. Each grant names `*`, a hostname, or `*.hostname`, one or more action kinds, and an expiry (1 hour, today, 7 days, or forever). The browser runtime reads the same store synchronously before every mutating browser tool call; navigation and reading never need a grant. A call without a matching grant asks the approval answerer for a one-shot decision, and a refusal fails the call with nothing done.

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

Compose it beside the storage domain. The browser bundle inserts it automatically before the browser runtime and the permission card.

`list()` returns active grants, pruning expired records. `grant({ site, kinds, until })` validates the site, the non-empty action set, and the future expiry, deduplicates an identical grant, enforces the 50-grant limit, and returns either the stored grant or an actionable refusal. `revoke(id)` deletes one grant. The Host-only `allows(host, kind)` method answers the runtime guard.

<a id="understand-the-implementation"></a>
## Understand the implementation

`BrowserPermissionsService` opens one storage domain with a grants table and a ready promise. Validation and matching live in `grants.ts`: hostnames and `*.hostname` forms, the action-kind union, expiry pruning, and the 50-record cap. The Remote exposes the card's list, grant, and revoke operations; the browser runtime reads `allows()` directly, so a call never waits for a Client round trip.

<a id="further-exploration"></a>
## Further Exploration

- [Browser use subsystem page](../../../docs/subsystems/browser-use.md) for the guard and ownership model.
- [Permission card](../client-ui-browser-use/README.md) for the Plugins-page surface.
- [Browser runtime](../browser-use-runtime/README.md) for the per-Session tool lifecycle.

## Model Experience

None, as the store grants or refuses browser tool calls without contributing prompt text.

#### KV Cache effect

No direct effect; the guard runs outside model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Action kinds are tool-derived** — the store records what the browser runtime classifies (`page`, `upload`, `download`, `script`), not the DOM intent of one click.
- **Expiry is wall-clock** — a grant expiring while a browser call is in flight still allowed that call at the moment it started.
- **No refund surface** — revoking a grant stops later calls; it does not undo a browser effect already applied.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

The runtime treats the service as optional with `ctx.get('browserPermissions')`; a composition without the store keeps the previous browser behavior and does not ask for site approval.
</details>
