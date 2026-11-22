---
description: "MCP connectors card on the Plugins page: server list, live state, restart, probe, and enablement."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-connectors

English | [中文](README.zh.md)

## Summary

The Plugins-page connectors card. It lists every MCP server the Host manages, shows its transport and live state, offers restart, probe, and an enabled switch, adds stdio or streamable-http servers, and deletes user-layer entries. It writes through the manager's settings form; environment variables and headers render as names only. The connectors bundle mounts the card on its Plugins page.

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

The card is part of the [connectors bundle](../connectors-bundle/README.md); enable that bundle and open its page in **Plugins**. The card reads the manager's `watch` stream and the `mcp-manager` settings document.

Each row shows the server name, its transport, and its live state. **Connected** rows show the registered tool count; **disabled** rows keep their configuration; a failed row shows the manager's diagnostic. **Restart** rebuilds one server from its current entry, and **Probe** connects once, lists the advertised tools, and closes without touching the live instance. The **Enabled** switch writes the settings document's `servers.<name>.enabled`; switching it off unmounts the instance while keeping the entry.

**Add** opens one form: a unique name plus the stdio fields (command, arguments one per line, `KEY=VALUE` environment lines, working directory) or the streamable-http fields (URL, `Name: value` headers). Secrets belong in `${credential:NAME}` references. The form refuses an invalid or duplicate name and a missing command or URL before writing, and it keeps its draft when the Host refuses the write.

**Delete** removes only entries the user layer added. A profile-composed server is marked **Inherited** and can only be switched off. Secret values never render: environment variables and headers appear as names only.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details</summary>

[`mount.ts`](src/client/mount.ts) registers the card's dictionaries and its `plugins.bundle.config` entry keyed by the bundle name, then hands the manager's settings form and Remote calls to [`ConnectorsCardController`](src/client/connectors-card-controller.ts). The controller owns the state stream, row actions, and writes; [`ConnectorsCard`](src/client/ConnectorsCard.tsx) renders its snapshot. No MCP manager method is added: the card writes only through `ctx.configForms.get('mcp-manager')`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Connectors bundle](../connectors-bundle/README.md)
- [MCP manager](../../mcp/mcp-manager/README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as the card reads server state and writes one settings field without contributing model context.

#### KV Cache effect

No direct effect; the MCP manager owns the request-prefix effect when a server's tool catalog changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One entry per save** — the add form creates a server; editing an existing entry stays in the settings document.
- **Write-once commands and credentials** — the card adds and deletes entries but never edits an existing command, URL, or credential template.
- **Plugin-registered servers are read-only** — a plugin contributes such an entry for its own lifetime, so the card omits its switch and delete button.
- **Inherited entries cannot be deleted** — a server the profile composes can only be switched off; the user layer owns deletion.
- **Names only for secrets** — environment-variable and header values resolve on the Host and never reach the browser.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
