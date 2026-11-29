---
description: "Local OpenAI-compatible proxy over a single-session free web chat: durable local thread memory, automatic session rotation, and a prompt-level tool bridge that turns text-emitted calls back into native tool_calls."
kind: "package-reference"
---

# @deepseek-ai/dsh-freechat

English | [中文](README.zh.md)

## Summary

Point an OpenAI client, or the harness itself, at a signed-in DeepSeek web account. This package turns one `chat.deepseek.com` page into a local OpenAI-compatible route: `POST /v1/chat/completions` over loopback, thread memory persisted as JSONL, automatic rotation when the caller history diverges or exceeds a message or token budget, and a prompt-level bridge that turns `<tool_call name="…">{…}</tool_call>` text back into native tool calls the harness executes. The harness reaches the route through its own `openai-completions` provider row, so the agent loop, session log, and tool pipeline stay untouched. Automating the web chat can restrict the account.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

Mount the plugin on a profile and point a provider route at the proxy it starts:

```yaml
- insert:
    - id: freechat
      name: '@deepseek-ai/dsh-freechat'
      config:
        server: { host: 127.0.0.1, port: 8788, token: local-token }
        transport: { kind: cdp, pollMs: 300, idlePolls: 3, readyTimeoutMs: 60000 }
        cdp: { port: 9222, url: https://chat.deepseek.com/ }
        storage: { directory: .freechat }
        connectors: { file: mcp.servers.json }

    - id: llm-pi-ai-free-web
      name: '@deepseek-ai/dsh-llm-pi-ai'
      config:
        providers:
          free-web:
            api: openai-completions
            baseURL: http://127.0.0.1:8788/v1
            apiKeyEnv: FREECHAT_TOKEN
            models:
              - id: deepseek-web-chat
                name: DeepSeek Web Chat
                contextWindow: 128000
                maxTokens: 8192
```

`cordis.patch.example.yml` in this package is the complete version of that patch. `FREECHAT_TOKEN` must hold the same value as `server.token`; the proxy answers `401` for any other credential.

A Desktop deployment sets `transport: { kind: electron-guest }` and drops the `cdp` section: the Desktop app supplies the guest port over its Host IPC channel. The example's `cdp` block configures a standalone browser deployment.

Endpoints:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/models` | Playable routes from the model registry. |
| `POST` | `/v1/chat/completions` | Streaming or one-shot completion. |
| `POST` | `/admin/threads/:id/reset` | Drop the live web conversation of one thread; the next turn rotates. |
| `GET` | `/admin/state` | Model descriptors and thread rows (generation, turns, live flag) for scripts and other local clients. |
| `GET` | `/healthz` | Liveness. |

The rotation budgets are `context.maxMessages`, `context.maxTokens`, `context.replayTail`, and `context.maxCharsPerMessage`. A request that names a model outside the registry is refused with `400 MODEL_NOT_FOUND` rather than forwarded to a route the account cannot play.

### Plugins page card

`src/client/` holds the browser half: a `plugins.item` card on the Plugins page whose one-liner describes the bridge and whose page lists the routes and one row per thread (generation, turns, last update, live flag) and resets one thread's live web conversation. The page reaches the bridge through the `freechatAdmin` Host Remote (`state` and `resetThread`), which reads the kernel and the model registry directly, so the proxy's bearer token stays on the Host and the browser never calls the loopback origin.

The card has its `dsh.client` manifest, `./client` export, `tsdown.client.ts` bundle, generated `./typert` and `./remote` faces, and `tsconfig.client.json` face. It is deliberately absent from the shipped Web composition: default-product isolation forbids experimental packages in `packages/bundle/web-app`. A profile that loads the package adds the row itself; the proxy and its admin routes work without the card.

### Transports

`transport.kind: electron-guest` is the Desktop path. The Desktop app embeds the signed-in chat page in its Chat tab and supplies the guest port automatically over its Host IPC channel: `DesktopIpcGuestPort` posts each script to the Electron main process and resolves the matching result. A Desktop deployment needs no separate Chrome, no debugging port, and no shell-provided service, and the user signs in once in that tab.

Outside the Desktop app, `transport.kind: cdp` drives a Chromium tab. Start Chromium with a persistent profile and a debugging port, then sign in to the chat once:

```text
chrome.exe --remote-debugging-port=9222 --remote-allow-origins=* --user-data-dir=<persistent-dir> https://chat.deepseek.com/
```

`CdpGuestPort` attaches to a dedicated tab and drives the existing DOM transport; it never reads cookies or tokens. While the page is still on the sign-in screen, a turn fails with an actionable error instead of hanging. A Web-only deployment still needs that browser, because the signed-in page is what serves the account. A shell may also supply its own `freeChatGuestPort` service, which takes precedence over the Desktop IPC fallback; `loopback` needs no browser.

## Understand the implementation

One request travels through five stages:

1. **Normalize.** `kernel/messages.ts` projects each wire message onto deterministic text plus a fingerprint. Tool results become `<tool_result>` blocks; an assistant tool call is replayed as `<tool_call>` text.
2. **Plan.** `kernel/context-window.ts` compares the caller fingerprints against `ThreadState.synced`. A shared prefix shorter than the synced history means the caller rewrote, compacted, or switched conversations, and the plan rotates. Otherwise the delta is sent to the live session, with assistant echoes dropped because the web chat already holds them.
3. **Drive.** `kernel/kernel.ts` holds one live `WebChatSession` per thread under a `SessionLock`, so two harness requests for one account never interleave. A transport failure drops the session; the next turn restores from memory instead of continuing a page that is no longer there.
4. **Parse.** `tools/tool-parser.ts` streams text and complete calls out of the answer, holding back any suffix that could still become a tag.
5. **Commit.** The turn is appended to `threads/<id>.jsonl` and the index, and the stream ends with a `finish` frame whose `reason` is `tool_calls` when the answer called a tool.

`transport/loopback.ts` is a scripted transport for tests and for a deployment that only exercises the proxy. `transport/electron-guest.ts` drives the desktop's signed-in `<webview>` through a `GuestPort`: it fills the composer, submits, and polls the rendered answer until the stop control disappears. `transport/desktop-ipc.ts` is the port the Desktop Host supplies: it posts one `freechat-guest-evaluate` request per script over `process.send`, resolves the matching `process.on('message')` response, and fails a script that stays unanswered for 30 seconds. Neither implementation reads cookies, storage, or tokens.

`connectors/registry.ts` parses the `mcpServers` document, validates every entry, and normalizes both forms into the flat entry the harness MCP manager consumes: `command` selects the stdio transport, `url` selects streamable HTTP.

## Further Exploration

- [`@deepseek-ai/dsh-llm-pi-ai`](../../llm/llm-pi-ai/README.md) — the `openai-completions` provider route that points at this proxy.
- [`@deepseek-ai/dsh-mcp-manager`](../../mcp/mcp-manager/README.md) — the fleet that consumes the normalized connector entries.
- [`@deepseek-ai/dsh-client-ui-work-mode`](../../client/ui-work-mode/README.md) — the desktop guest that already embeds the signed-in chat page.

## Model Experience

### Tool protocol and catalog

#### What the model sees

When the caller offers tools, the composed system contract appends a `<tool_protocol>` block with the exact call form and an `<available_tools>` list that carries each tool's name, a description clamped to 400 characters, and its JSON parameter document clamped to 2,000 characters. A request without tools keeps the contract untouched, so a plain chat request is byte-identical to one sent without the bridge.

#### Token effect

One fixed protocol block plus one declaration per offered tool; the additions grow with the offered catalog and are absent when the caller offers no tools.

#### KV Cache effect

The catalog is the stable tail of the composed system contract while the offered tool set is unchanged. Adding or removing a tool changes that contract, so the planner treats the caller history as divergent and opens a new web conversation, which discards the upstream prefix cache.

### Rotation preamble and replayed history

#### What the model sees

Replacing a live conversation sends one rebuilt prompt: the reset notice, the system contract inside `<instructions>`, one `- <role>: <first line>` digest line per older message, and the newest `context.replayTail` messages verbatim inside `<recent_conversation>`. A first turn with no committed thread state sends the caller messages unchanged instead. Tool results appear as `<tool_result call_id="…" name="…">` blocks and replayed assistant calls as `<tool_call id="…" name="…">` blocks, and a caller that repeats delivered history receives `Continue from your last message.`

#### Token effect

Replacing a live conversation rebuilds the context as that single message: each digest line keeps the first line of one older message, truncated at 160 characters, and the verbatim tail is bounded by `context.replayTail`. A reused session adds only the new messages and drops assistant echoes the web chat already holds; crossing `context.maxMessages` or `context.maxTokens` replaces the conversation instead, and each message is clamped to `context.maxCharsPerMessage` before accounting.

#### KV Cache effect

A rotation discards the upstream prefix cache because the replacement conversation starts with a fresh preamble. A reused session sends only the delta, so the prefix stays reusable, and the package never reorders a live session's prompt, so a cache hit means the caller history extended the delivered history.

## Known Limitations and Deferred Work

- **Automating the web chat can restrict the account.** The bridge drives `chat.deepseek.com` through the site's own page. DeepSeek may limit or block the web account used for it; the Plugins page states this risk before the card is used. Do not enable the bridge on accounts you cannot afford to lose.
- **The Desktop guest port depends on the Desktop app.** `transport.kind: electron-guest` prefers a shell-provided `freeChatGuestPort` service and otherwise uses the Desktop Host IPC channel; it fails with an actionable error when neither is available. A Web-only deployment still drives `cdp`, so supplying that browser is part of the deployment.
- **One manual sign-in is required.** Neither browser-facing transport can authenticate: CDP attaches to a persistent Chromium profile and drives the page, and the Desktop path drives the Chat tab the user already signed in to. Until the account is signed in, turns fail with an actionable message. The default selectors are calibrated against the signed-in English/Russian web chat; a site redeploy with renamed hashed classes needs calibration here.
- **Storage is JSONL, not SQLite.** `ThreadStore` owns one append-only file per thread plus `index.json`. The interface exists so a `node:sqlite` or `dsh-storage-sqlite` implementation can replace it without touching the kernel.
- **One web account is assumed.** The lock serializes per thread, not per account, so two threads share the one signed-in page. Multi-account routing is out of scope.
- **Tool arguments are forwarded verbatim.** A malformed JSON body reaches the harness parser as-is instead of being repaired, because repair would change what the model said.
- **No real-composition test.** Coverage is unit tests plus an in-process proxy test; the Loader-driven `cordis.yml` composition test required for a product-visible plugin is not written.
- **Connector wiring stops at the document.** Entries are validated and normalized, but writing them into the running MCP manager's settings is deferred to the connector management surface.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
