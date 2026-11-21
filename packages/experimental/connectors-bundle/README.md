---
description: "Enable an MCP connectors card on the Plugins page: server list, state, restart, probe, and enablement."
kind: "package-bundle"
---

# @deepseek-ai/dsh-connectors-bundle

English | [中文](README.zh.md)

## Summary

Enable the **Connectors (MCP)** page in Plugins. The card lists every MCP server the Host manages, with its transport and live state, and offers restart, probe, and an enabled switch. It writes only `servers.<name>.enabled` through the settings document; secret values appear as names only. The MCP manager already ships in Web and Desktop, so the bundle adds the card alone.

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

In Web or Desktop, open **Plugins**, then **Experimental plugins → More**, and switch on **Connectors (MCP)**. An enabled bundle also appears in the main plugin list; switching it off returns it to the Experimental plugins list only.

Open the card to read the managed servers. **Connected** shows the registered tool count; **disabled** entries keep their configuration; a failed entry shows the manager's diagnostic. **Restart** rebuilds one server from its current entry, and **Probe** connects once, lists tools, and closes without touching the live instance — a disabled entry can be probed too.

The **Enabled** switch writes the settings document's `servers.<name>.enabled`: off unmounts the instance while keeping the entry. Environment variables and headers render as names only; values, commands, and URLs stay in the profile or settings document. The card never changes commands or credentials.

Sources and development builds run through the same profile switch:

```sh
pnpm run build
pnpm dsh web
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details</summary>

[`cordis.patch.yml`](cordis.patch.yml) inserts the card's client row, `@deepseek-ai/dsh-client-ui-connectors`. The card consumes `ctx.remote.mcpManager.watch` for the server list and states, `restart` and `probe` for the row actions, and `ctx.configForms.get('mcp-manager')` for the enabled flag; the row id is the settings namespace. It adds no MCP manager methods: configuration writes stay in the settings document, and the manager never receives a command from the browser. The manager row itself is part of [`dsh-web-app`](../../bundle/web-app/README.md).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Connectors card](../client-ui-connectors/README.md)
- [MCP manager](../../mcp/mcp-manager/README.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the MCP manager and the servers it mounts, which own the tools that reach model requests.

#### KV Cache effect

The card changes no request content; enabling or disabling a server through its switch follows the manager's own tool-catalog effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **List and state only in this version** — adding a server, deleting a user-layer entry, and the connectors catalog arrive with the next changes to the same bundle.
- **Writes the enabled flag only** — commands, URLs, and credentials remain in the profile or settings document; the card never edits them.
- **Plugin-registered servers are read-only** — an entry a plugin contributes is enabled while the plugin runs, so its switch does not appear.
- **Secrets stay opaque** — only variable and header names render; values resolve on the Host when a request is made.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
