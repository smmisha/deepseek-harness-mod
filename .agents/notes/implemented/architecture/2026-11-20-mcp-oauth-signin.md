# Agent Note: OAuth MCP connectors sign in through a local token gateway

Status: implemented

English | [中文](2026-11-20-mcp-oauth-signin.zh.md)

## Problem

MCP servers that protect themselves with OAuth need a browser or device sign-in, durable tokens, and a refresh path. The MCP client's Streamable HTTP transport sends static headers only, and the connectors card must not write a real access token into the settings document or expose it to the page.

## Decision

`@deepseek-ai/dsh-mcp-oauth` owns discovery, client selection, PKCE browser sign-in, the GitHub device flow, and token refresh. It uses the MCP SDK's protected-resource and authorization-server discovery and RFC 7591 dynamic registration, selects `none`, `client_secret_post`, or `client_secret_basic` from the authorization server's advertised methods, requires advertised S256 support for browser PKCE, and deliberately carries no client-metadata document, no DS Bot client id, and no `dsbot.app` association.

A successful sign-in becomes one `grant` record in the credential vault under the `mcp-oauth` scope: tokens plus the token endpoint, resource, scopes, client identity, and selected token endpoint authentication method a later refresh needs. The signed-in server is contributed to the manager as a runtime registration pointing at a loopback token gateway. The gateway checks a per-process nonce, substitutes the current access token, refreshes once after an upstream 401, and streams the answer back. A plugin restart therefore ends the registration while the grant stays stored, so the next sign-in restores it without a browser.

The connectors card mounts the package's generated Remote contribution and runs one Host-owned attempt per connector: the attempt opens the browser authorization page or the device verification page automatically, keeps the sign-in link as a fallback, and reports a cancellable starting state. A provider that refuses dynamic registration shows its setup link, the callback URI, Client ID, and Client Secret only when it requires a confidential client; missing authorization metadata reports unsupported OAuth. The card polls `status`, labels a row by the manager's connection state rather than the OAuth result, and never receives a token: disconnect removes the manager registration and the grant.

## Alternatives considered

**An `authProvider` in the MCP transport.** The transport would own refresh, retry, and the token lifecycle for every transport consumer, and the manager would still need a place to keep the sealed client information. The gateway keeps that behavior in the package that owns sign-in and leaves the transport with static headers.

**Writing `servers.<id>` through the settings document.** That persists the gateway address and key material shape across restarts and races the settings form. Runtime registration owns the entry's lifetime exactly and cannot outlive the process that serves its gateway.

**A client-metadata document (CIMD).** It couples the harness to one hosted client identity and an externally hosted document. Discovery, stored clients, dynamic registration, and the reader-supplied client id cover the catalog without it.

## Consequences

Signed-in servers disappear on Host restart until one sign-in restores them from the stored grant; the card reports that state. Only GitHub is supported as a device flow, and another device-only server needs its endpoints added before it can sign in. The gateway must bind loopback, so the manager and the OAuth package run in the same Host process.
