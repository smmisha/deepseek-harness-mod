# Connector catalog and OAuth remediation

English | [中文](2026-11-25-connectors-oauth-remediation-design.zh.md)

Date: 2026-11-25

Status: approved for implementation

## Goal

Make the MCP connector catalog truthful and reliable, open browser and device sign-in pages automatically where the provider permits it, and keep manual OAuth setup understandable for providers that require their own registered application.

## Audit baseline

The catalog contains 38 entries: 31 OAuth, six no-auth, and one API-key connector. Live unauthenticated probes and OAuth metadata discovery found 22 browser OAuth providers with dynamic registration metadata, six providers that require a reader-supplied OAuth application, one GitHub device-flow entry, two providers whose metadata requires a confidential DCR client, and one provider blocked by Cloudflare from the test network. All six no-auth endpoints returned tools without credentials. Amap correctly requires an API key.

The installed Desktop build and workspace share the same connector and OAuth source, so the findings apply to the current package.

## Catalog changes

- Replace the Zapier endpoint with `https://mcp.zapier.com/api/v1/connect`.
- Replace the Cloudflare account endpoint with `https://mcp.cloudflare.com/mcp`.
- Replace the Amap key-creation link with `https://lbs.amap.com/api/mcp-server/create-project-and-key`.
- Remove the GitHub `X-MCP-Toolsets` header because the OAuth path does not forward it and the listed `context` toolset is no longer documented.
- Add provider setup links for GitHub (`https://github.com/settings/developers`), Figma (`https://www.figma.com/developers/apps`), Asana (`https://app.asana.com/0/my-apps`), Box (`https://account.box.com/developers/console`), HubSpot (`https://app.hubspot.com/developer/console`), and Slack (`https://api.slack.com/apps`). These entries render a localized “Setup required” hint but remain available in the catalog and recommendations.
- Keep Context7 and Hugging Face as no-auth entries because live MCP initialization and tool listing succeed without credentials.
- Keep Square in the catalog. A Cloudflare block from one network is not proof that the provider is globally unavailable; an actual connection failure remains visible in the connector row.

## OAuth protocol

Preserve the discriminated `McpOAuthStart` result through the Client instead of flattening it to a URL or `undefined`.

The result union gains an `unsupported` variant for missing authorization or token metadata. The `needs-client` variant carries the loopback redirect URI when manual browser registration needs one and the token endpoint authentication method the provider requires.

The sign-in request accepts an optional client secret for confidential manually registered clients. GitHub device flow continues to require only a Client ID.

## Host lifecycle

One Host-owned attempt controls discovery, registration, callback setup, pending browser approval, and device polling.

- Cancellation is available while the attempt is starting and aborts setup work before it can publish a late pending attempt.
- A browser callback listener stays open between `needs-client` and continuation with a Client ID, so the callback URI shown to the reader remains valid.
- Continuation reuses that listener and discovery result when the connector and URL still match.
- Sign-out, cancellation, and plugin disposal close setup listeners and pending attempts.
- In-flight gateway refreshes are aborted and awaited before grant deletion, so a late refresh cannot recreate a revoked grant.
- Cancellation during grant persistence restores any pre-existing grant instead of deleting it.
- Gateway startup shares one bind operation, never publishes port 0, and retries cleanly after a failed bind.
- Callback listener cleanup closes active connections and has a bounded deadline.
- A Client generation check rejects late start and status results after cancellation, replacement, or disposal.
- Status polling never overlaps and temporary polling failures retain the current waiting state.
- Disposal requests cancellation of a still-open Host attempt.

## Dynamic client registration

Choose `token_endpoint_auth_method` from provider metadata instead of always requesting `none`.

- Prefer `none` when advertised.
- Otherwise use `client_secret_post` when advertised.
- Otherwise use `client_secret_basic` when advertised; an omitted `token_endpoint_auth_methods_supported` also defaults to `client_secret_basic` under RFC 8414.
- An explicitly empty or unsupported-only method list does not fall back to `none`; dynamic registration is unavailable.
- Browser PKCE requires advertised S256 support; omitted `code_challenge_methods_supported` is unsupported.
- Store any issued client secret and the selected token endpoint authentication method in the OAuth grant and use them during code exchange and refresh.

Only definitive registration refusals such as 400, 401, 403, 404, 405, and 422 produce `needs-client`. Rate limits and server failures remain retryable errors. Missing authorization metadata produces `unsupported`, not a Client ID prompt.

## Client behavior

- Connect performs one sign-in attempt and shows a cancellable starting state.
- Browser results open the authorization URL automatically. Web keeps the placeholder-popup strategy; Desktop falls back to a direct HTTP(S) `window.open`, which the existing shell policy hands to the system browser.
- Continuing after Client ID entry uses the same automatic-opening path.
- Device results open the verification page automatically and retain the code, expiry, link, and cancellation controls.
- Browser-open failure does not cancel OAuth. The sign-in link remains available as a fallback.
- Starting another connector cancels and awaits the previous connector's Host attempt before replacing it.
- Manual setup shows the provider setup link, callback URI and copy action when applicable, Client ID, and Client Secret only when the provider requires one.
- Settings-configured OAuth entries remain ordinary configured servers; only OAuth-managed runtime registrations offer Disconnect.
- Error copy distinguishes unsupported OAuth, temporary registration failure, cancellation, expiry, and provider refusal.
- OAuth completion means signed in. The manager status alone determines whether the MCP connection is healthy; configured but failed or disabled entries must not be labeled connected.

## Tests and verification

- Catalog tests pin canonical URLs, setup links, auth kinds, and the absence of the removed GitHub header.
- OAuth unit tests cover DCR auth-method selection, confidential client secrets, refusal versus 429/5xx, missing metadata, callback reuse, cancellation during setup, and late-result rejection.
- Component tests cover automatic browser and device opening, blocked-popup fallback, resumed Client ID flow, manual setup details, and cancellation states.
- Mount tests retain envelope coverage for sign-in, status, cancellation, and sign-out.
- The real Web connector scenario verifies that GitHub reaches the Client ID setup phase without hanging and can cancel it.
- Run focused suites, typechecks, lint, `build:artifacts`, `build:check`, and the real Web connector e2e.
- Build a new unsigned Windows x64 Desktop installer and report its path and SHA-256.

## Non-goals

- No universal Desktop external-link IPC service in this change.
- No automatic creation of provider OAuth applications.
- No claim that every provider has completed a real authorized sign-in; live verification remains bounded to unauthenticated protocol and metadata checks.
- No deletion of Square based solely on a network-specific Cloudflare response.
