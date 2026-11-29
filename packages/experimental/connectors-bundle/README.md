---
description: "Enable an MCP connectors card on the Plugins page: server list, state, restart, probe, and enablement."
kind: "package-bundle"
---

# @deepseek-ai/dsh-connectors-bundle

English | [中文](README.zh.md)

## Summary

Enable the **Connectors (MCP)** page in Plugins. The card offers a catalog of MCP services with search and category filters, lists every MCP server the Host manages with its transport and live state, and supports connect, add, delete, restart, probe, and an enabled switch. OAuth connectors sign in through the bundled OAuth package. It writes through the manager's settings form; secret values appear as names only. The MCP manager already ships in Web and Desktop, so the bundle adds the card and its sign-in service.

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

Open the card to browse the catalog and the managed servers. Search matches names, ids, and descriptions; the chips filter one category; **Recommended** ranks GitHub, Notion, Linear, Figma, and Slack; each category previews three entries with **Show all**. **Connect** writes one server for a no-sign-in entry; a key entry first asks for the key, stores it in the credential vault, and keeps only a `${credential:NAME}` reference.

An OAuth entry starts sign-in and opens the browser authorization or device verification page automatically. The sign-in service discovers the authorization server, registers the client when the server allows it, and asks for a client id when it does not. Providers that require a separate OAuth application show a setup link, the callback URI when applicable, and Client Secret only for confidential clients. The stored grant stays in the credential vault; the manager entry points at a local token gateway, so the access token never reaches the settings document. After a Host restart the entry needs one sign-in again, which restores it from the stored grant without the browser.

**Connected** shows the registered tool count; **disabled** entries keep their configuration; a failed entry shows the manager's diagnostic. **Restart** rebuilds one server from its current entry, and **Probe** connects once, lists tools, and closes without touching the live instance — a disabled entry can be probed too.

**Add** opens a form for one server: a unique name and either the stdio fields (command, one argument per line, `KEY=VALUE` environment names, working directory) or the streamable-http fields (URL and `Name: value` headers). Secrets belong in `${credential:NAME}` references rather than values. The card refuses an invalid or duplicate name and a missing command or URL before any write.

**Delete** removes only an entry the user layer added; a server composed by the profile is marked **Inherited** and can only be switched off. The **Enabled** switch writes `servers.<name>.enabled`. Values, commands, and URLs stay in the profile or settings document; the card never displays a secret value.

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

- **OAuth sign-in supports browser PKCE and the GitHub device flow** — another server that only offers a device flow needs its endpoints added to the package before it can sign in.
- **A Host restart ends signed-in entries** — the grant stays stored, so the next sign-in restores the entry from it without a browser.
- **One entry per connect or save** — the catalog creates a server entry; editing an existing entry stays in the settings document.
- **Commands and credentials are write-once here** — the card adds and deletes entries but never edits an existing command, URL, or credential template.
- **Plugin-registered servers are read-only** — an entry a plugin contributes is enabled while the plugin runs, so its switch and delete button do not appear.
- **Inherited entries cannot be deleted** — a server the profile composes can only be switched off; the user layer owns deletion.
- **Secrets stay opaque** — only variable and header names render; values resolve on the Host when a request is made.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
