# Browser use

English | [中文](browser-use.zh.md)

Browser use lets a model inspect and operate web pages through a configured backend. DSH owns the task loop; the provider supplies browser operations and keeps browser state across turns of one live Session.

## Choose a provider

Mount [`dsh-browser-use`](../../packages/browser-use/browser-use/README.md) and one provider in the same composition. The providers are experimental public npm packages and require explicit activation. Their initial browser engine is Chromium.

| Provider | Integration |
|---|---|
| [Playwright MCP](../../packages/experimental/browser-use-playwright-mcp/README.md) | Playwright's browser-control MCP tools |
| [Chrome DevTools MCP](../../packages/experimental/browser-use-chrome-devtools-mcp/README.md) | Chrome DevTools inspection and control through MCP |
| [Stagehand](../../packages/experimental/browser-use-stagehand-native/README.md) | Native browser operations with AI-assisted actions, observation, and extraction |

The shared service registers only a name and rejects any second provider, including another instance with the same name. It has no common browser-operation methods, browser resources, or model-controlled selector. Provider configuration in a profile or preset selects launch or attachment for that activation.

## Session ownership

A launched browser belongs to the exact live Agent and Session that uses it. Calls across turns reuse that browser. Disposing the Session runtime closes its launched resources; reloading or forking a Session starts fresh browser state. Browser profiles and login state are not restored from the Session log.

An attached browser remains externally owned. The provider reserves it for one Session within that provider instance, preserves its existing browser state, and rejects simultaneous attachment by another Session. Teardown disconnects and leaves the external browser running. Separate DSH processes and other clients remain outside this reservation.

Provider shutdown stops tool admission and waits for owned work and resource cleanup before releasing the shared provider registration. Cancellation cannot undo a browser action already delivered.

## MCP initialization

An MCP provider initializes one client for each live Agent created after the provider loads. The existing serial `agent/created` event awaits connection and discovery before creation or resume completes and queued input runs. The client remains with the Session across turns. Startup failure or cancellation rejects creation or resume and triggers client cleanup.

If an attachment is busy, that activation continues without the browser and does not retry on later turns. After release, a newly created or resumed activation can acquire it. Loading or reloading the provider does not adopt already active Sessions; the [shared runtime](../../packages/experimental/browser-use-runtime/README.md) owns these initialization rules.

## Tools and recorded results

Provider tools use the normal DSH execution pipeline and Session log. The providers own their tool schemas, result rendering, image support, configuration, and upstream limitations; the shared service adds no model-visible content. Stagehand's AI-assisted operations use its explicitly configured native model while DSH retains the task loop. DSH model routing, credential reuse, underlying inference request/response capture, and integration into Session usage accounting are deferred; returned SDK data and metadata remain ordinary logged tool results.

Browser MCP connections also expose [resources and server instructions](mcp.md). Resource calls addressed to a browser server use its Session queue and reject other Sessions; server instructions are assembled only for its owning Session.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-browser-use-provider-registration.md) explains the registration-only service and per-Session ownership.

## Permissions

The browser bundle mounts [`dsh-browser-use-permissions`](../../packages/experimental/browser-use-permissions/README.md) beside the runtime. Its `ctx.browserPermissions` service stores at most 50 site-scoped grants; each grant names `*`, a hostname, or `*.hostname`, one or more action kinds (`page`, `upload`, `download`, `script`, or `*`), and an optional expiry. Plain hostnames match their subdomains and `*.hostname` matches only subdomains; expired grants are pruned. The browser runtime reads the store synchronously through `allows(host, kind)`.

The runtime guard classifies every browser MCP tool call. Navigation and reading tools always run and refresh the Session's remembered site from `navigate_page`/`new_page`. `click`, `fill`, `fill_form`, `press_key`, and `hover` are page actions; `upload_file` is an upload; `download_file` is a download; `evaluate_script` is a script; an unknown browser tool is treated as a page action. Without a matching grant the guard asks `ctx.approval` for a one-shot decision and only `allowed-once` proceeds; any other outcome fails the tool call with nothing done. Compositions without the permission service keep the previous browser behavior.

The [permission card](../../packages/experimental/client-ui-browser-use/README.md) lists grants, adds one for a site, actions, and term, and revokes it. Payments cannot be identified reliably from tool names and arguments: the guard only refuses calls whose string arguments carry payment details, while an opaque page click remains covered by the page grant.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxbrowserpermissions--browserpermissionsservice"></a>

### `ctx.browserPermissions` — `BrowserPermissionsService`

Browser permission store behind the `browserPermissions` Remote.

The storage domain opens in the background on construction, so allows answers from memory without awaiting storage; it denies every action until the domain is open and after the plugin is disposed.

```ts cordis-catalog
/**
 * List active grants, deleting expired records best-effort.
 *
 * Views arrive newest first; equal creation times order by ascending grant id,
 * so the order is stable. A failed prune is logged and the active grants are
 * still returned.
 * @returns client-safe views of the unexpired grants.
 */
@Remote async list(): Promise<readonly BrowserGrantView[]>

/**
 * Validate and store one grant request.
 *
 * Invalid site, action, or expiry values and a full store return an actionable
 * refusal instead of throwing. An exact repeat of a stored grant returns that
 * grant without a second write. Storage failures reject.
 * @param request - site, action kinds, and optional expiry to store.
 * @returns the stored or already-present grant view, or the refusal message.
 */
@Remote async grant(request: BrowserGrantRequest): Promise<BrowserGrantOutcome>

/**
 * Delete one grant by id; an unknown id is a no-op.
 * @param id - grant identity shown by the card.
 */
@Remote async revoke(id: string): Promise<void>

/**
 * Whether a stored grant admits one browser action on a host.
 *
 * Reads the open store synchronously from memory, never storage, so the guard
 * gets a decision without awaiting. Before the domain is open, and after
 * disposal, every action is denied. The host is trimmed and lowercased here;
 * an empty host is admitted only by a `*` site grant.
 * @param host - target host as the guard observed it.
 * @param kind - concrete browser action the guard is about to perform.
 * @param at - instant to compare expiries against, in epoch milliseconds; defaults to now.
 * @returns whether an unexpired grant covers that site and action at that instant.
 */
allows(host: string, kind: BrowserActionKind, at: number = Date.now()): boolean
```

Source: [`packages/experimental/browser-use-permissions/src/index.ts`](../../packages/experimental/browser-use-permissions/src/index.ts)

<a id="ctxbrowseruse--browseruseregistry"></a>

### `ctx.browserUse` — `BrowserUseRegistry`

Owns one optional provider registration in the shared browser-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: BrowserUseProviderName): () => Promise<void>
```

Source: [`packages/browser-use/browser-use/src/index.ts`](../../packages/browser-use/browser-use/src/index.ts)
<!-- END GENERATED cordis-surface -->
