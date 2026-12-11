# Agent Note: Browser actions are gated by site-scoped permission grants

Status: implemented

English | [中文](2026-11-21-browser-site-permissions.zh.md)

## Problem

The browser MCP providers expose page-changing tools with no site boundary: a Session can click, type, upload, download, or run scripts on any page it can navigate to. The reference DS Bot gates these actions per Bot and site, asks the owner for one-shot approval when no grant exists, and keeps a bounded grant roster. The DSH browser runtime has no equivalent store, and its tool layer sees only MCP tool names and JSON arguments, not the DOM element behind a click.

## Decision

`@deepseek-ai/dsh-browser-use-permissions` owns one `ctx.browserPermissions` Remote service backed by a storage domain. A grant names `*`, a hostname, or `*.hostname`, one or more action kinds (`page`, `upload`, `download`, `script`, or `*`), and an optional expiry; at most 50 grants are stored and expired grants are pruned. The service exposes `list`, `grant`, and `revoke` to the Plugins card and a plain synchronous `allows(host, kind)` to the browser runtime.

`@deepseek-ai/dsh-browser-use-runtime` classifies every browser MCP tool call. Navigation and reading tools always run and refresh the Session's remembered site from `navigate_page`/`new_page`. `click`, `fill`, `fill_form`, `press_key`, and `hover` are page actions; `upload_file` is an upload; `download_file` is a download; `evaluate_script` is a script; an unknown browser tool is a page action. Without a matching grant the guard asks `ctx.approval.request` for a one-shot decision; only `allowed-once` proceeds. Any other outcome fails the call with nothing done. A composition without the service keeps the previous behavior.

The browser bundle inserts the service and the `@deepseek-ai/dsh-client-ui-browser-use` card. The card lists grants, adds one from a site, action set, and term (1 hour, today, 7 days, forever), and revokes it.

## Alternatives considered

**DOM-based classification like the DS Bot reference.** The MCP layer receives tool arguments only; the DOM element text and form target stay inside the provider process. Reproducing the reference would need a second IPC surface from the MCP server or a provider-specific card classifier, and would still miss opaque script execution.

**Deny every page-changing tool.** The browser would only read pages, which removes the feature the bundle exists for. Grants plus one-shot approval keep the owner in control without forbidding work.

**Store grants in the card.** The runtime guard must answer synchronously before a tool runs, including when the card is not mounted. A Host service with storage and a plain `allows` method is the only current consumer that both surfaces can share.

## Consequences

Grants follow the last explicit `navigate_page`/`new_page` URL for a Session; a page opened by a click is checked against that last known site until the next navigation. Payment intent cannot be identified reliably from tool names and arguments: the guard only refuses calls whose string arguments carry payment details, so an opaque page click stays inside the caller's page grant. The permission service is optional in the runtime (`ctx.get`), so standalone compositions keep the previous behavior and do not ask for site approval. Revoking a grant stops later calls but cannot undo a browser effect already applied.
