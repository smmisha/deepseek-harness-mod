---
description: "OAuth sign-in for MCP connectors with loopback callbacks, durable grants, and a local token gateway."
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-oauth

English | [中文](README.zh.md)

## Summary

The `mcpOAuth` Remote signs in to OAuth-protected MCP servers. It discovers the authorization server, registers a client, runs PKCE in the browser (or a GitHub device flow), keeps the grant in the credential vault, and contributes the signed-in server to the MCP manager through a local token gateway. The connectors card mounts this package's generated `/remote` contribution when the connectors bundle is enabled.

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

Compose it beside the MCP manager and a writable credential provider. `callbackPort` (0 picks a free port), `gatewayPort` (0 picks a free port), `signInTimeoutMs`, and `requestTimeoutMs` are the only configuration.

`signIn({ id, name, url, scopes?, clientId?, clientSecret?, device? })` answers with `connected`, `browser` plus the authorization URL, `device` plus a user code and expiry, `needs-client` plus the callback URI and token authentication method when manual browser registration needs them, `unsupported` when required OAuth metadata is missing, or `rejected` with a reason. A stored grant whose token still works restores the manager entry without a browser. `status(id)` reports `idle`, `starting`, `pending`, `connected`, or `error`; the card polls it while a browser or device attempt runs. `cancel(id)` aborts setup or a pending attempt without touching a stored grant. `signOut(id)` withdraws the manager entry and deletes the grant.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

Discovery probes the MCP endpoint, reads the `WWW-Authenticate` challenge, then the protected-resource and authorization-server metadata documents; an older server that publishes its authorization server on the MCP origin is accepted. A reader-supplied or previously stored client id comes first, otherwise RFC 7591 dynamic registration. Registration selects `none`, `client_secret_post`, or `client_secret_basic` from provider metadata, and the grant retains the selected method for refresh. A definitive registration refusal or a missing registration endpoint returns `needs-client`; rate limits, server failures, and missing authorization metadata remain errors. The callback listener stays open while the reader registers a manual browser client, so the returned callback URI remains valid for continuation. This package never presents itself as DS Bot: no client-metadata document, no fixed DS Bot client id, and no `dsbot.app` address.

The browser flow binds a loopback listener on `127.0.0.1`, generates an S256 PKCE verifier, and exchanges the code for tokens. The GitHub device flow posts to GitHub's device endpoints and polls until the reader confirms the code. Both map onto one grant record in the credential vault: `grant` kind, owner scope `mcp-oauth`, with the token endpoint, resource, scopes, client identity, and token expiry a later refresh needs.

The real access token never reaches the manager's server entries. Sign-in starts one gateway on `127.0.0.1:<gatewayPort>`, contributes `servers.<id>` as a runtime registration pointing at `http://127.0.0.1:<port>/c/<id>` with a per-process nonce, and the gateway substitutes the token, refreshes it once on an upstream 401, and streams the answer back. The registration disappears with the plugin, and sign-out removes it together with the grant.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[MCP subsystem](../../../docs/subsystems/mcp.md) and [credentials subsystem](../../../docs/subsystems/credentials.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the MCP manager and its contributed servers, the tools of a signed-in connector reach later model requests.

#### KV Cache effect

No direct effect; the package adds no prompt text.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **GitHub device flow only among device flows** — other authorization servers must publish browser metadata; generic RFC 8628 endpoints are not discovered yet.
- **One gateway process** — the contributed entry points at this process's gateway; restarting the Host ends signed-in entries and they need sign-in again (tokens stay stored, so a later sign-in restores the entry without the browser).
- **No dynamic client persistence across profiles** — the client identity is stored inside the grant, so it follows the grant, not the server URL.
- **Plain-HTTP loopback only for upstreams** — a non-loopback MCP endpoint must be `https`.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
