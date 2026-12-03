---
description: "Enable optional browser control: one Chrome window per Session through the Chrome DevTools MCP provider."
kind: "package-bundle"
---

# @deepseek-ai/dsh-browser-use-bundle

English | [中文](README.zh.md)

## Summary

Enable browser control from Plugins. The bundle composes the browser-use provider slot with the pinned Chrome DevTools MCP provider and a permission card, so each Session can open Chrome and work with pages: navigation, clicks, text input, snapshots, and console or network inspection. Navigation and reading are always allowed; actions that change a page, upload or download files, or run scripts need a grant for the current site, which the card lists, adds, and revokes. It ships off in the Experimental plugins list. A visible Chrome window is launched per Session, and Google Chrome must already be installed.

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

In Web or Desktop, open **Plugins**, then **Experimental plugins → More**, and switch on **Browser control**. An enabled bundle also appears in the main plugin list. The switch saves the bundle selection in the profile's `package.json`; switching it off removes the provider rows and withdraws the browser tools from live Sessions.

The first browser tool call in a Session launches a visible Chrome window; closing the Session closes that browser. The bundle requires Google Chrome installed on the Host. It does not download a browser and does not select another engine: the pinned `chrome-devtools-mcp` server is part of the installation.

Open the bundle's detail page to manage **browser permissions**. A grant names a site (`*`, `example.com`, or `*.example.com`), one or more actions (page actions, uploads, downloads, scripts), and an expiry (1 hour, today, 7 days, or forever). The guard allows navigation and reading without a grant; any other browser action on a site without a matching grant asks for one-shot approval, and a refusal fails the call with "Nothing was done: the browser action is not permitted." Grants live in a new tab of the card and survive Host restarts; at most 50 are stored.

The provider reads its configuration from the profile layer. Override it in `cordis.patch.yml` when the defaults do not fit: `headless: true` keeps the window invisible, `executablePath` names another Chrome executable, and `mode: attach` with `endpoint` attaches to a browser started separately. See [Browser control details](docs/DETAIL.md).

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

[`cordis.patch.yml`](cordis.patch.yml) inserts the `browser-use` provider registry, the `browser-use-permissions` grant service, the Chrome DevTools provider, and the permission card into the profile. The registry admits exactly one provider; the bundle names the Chrome DevTools one. Per-Session browser processes, tool registration, and disposal belong to the [provider](../browser-use-chrome-devtools-mcp/README.md) and the shared [runtime](../browser-use-runtime/README.md); the configuration schema is that provider's `Config`. The runtime consults the grant service before a browser tool may change a page, upload, download, or run a script. Later profile patches can override the row's settings. Disabling the bundle removes the inserted rows and the tools they registered.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Provider](../browser-use-chrome-devtools-mcp/README.md)
- [Session browser runtime](../browser-use-runtime/README.md)
- [Browser-use registry](../../browser-use/browser-use/README.md)

-----

<a id="model-experience"></a>
## Model Experience

### Browser tools per live Session

#### What the model sees

While the bundle is enabled, each live Session receives the browser tool catalog from the Chrome DevTools MCP provider, exposed as `mcp__chrome-devtools-mcp__<tool>`, with its schemas and guidance. Disabling the bundle withdraws the tools; the [provider](../browser-use-chrome-devtools-mcp/README.md) and [MCP client](../../mcp/mcp-client/README.md) own their names, schemas, and results.

#### Token effect

Enabling adds the provider's tool schemas and guidance to every request of a live Session; disabling removes them. Browser results and page snapshots enter the conversation only as tool results, with the sizes described by the provider.

#### KV Cache effect

The tool catalog and guidance are part of the request prefix, so enabling or disabling the bundle changes cache identity for later requests in that Session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Chrome must be installed** — the bundle ships the MCP server, not a browser. A Host without Google Chrome cannot launch it, and no other engine is selected.
- **One browser per enabled Session** — every enabled Session starts its own Chrome window when the first browser tool runs. Reuse across Sessions needs `mode: attach` to an externally started browser.
- **Visible window by default** — the shipped layer starts Chrome with `headless: false`; set `headless: true` in the profile when a window is undesirable.
- **Grants follow the last explicit navigation** — the guard learns the current site from `navigate_page` and `new_page`. A page opened by a click is checked against that last known site until the next explicit navigation.
- **No wallet boundary** — payments and card fields cannot be identified reliably from MCP tool names and arguments. The guard only fails calls whose text arguments look like payment details; a payment attempted through opaque page clicks still reaches the site under the caller's page grant.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
