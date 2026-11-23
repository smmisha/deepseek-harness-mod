# IM bridge

English | [中文](im.zh.md)

## Summary

The IM bridge turns external messenger chats into ordinary harness Sessions. One Host service, `ctx.im`, owns the durable connection records, the live platform transports, owner-approved senders, one Session per external chat, and the strict per-chat prompt queue. Every IM Session runs the `workspace-write` permission preset inside the bridge workspace, so unattended turns stay inside that directory. The package reference owns the platform list and card behavior; this page owns the service vocabulary.

## Table of Contents

- [Vocabulary](#vocabulary)
- [Connections and credentials](#connections-and-credentials)
- [Senders and chat binding](#senders-and-chat-binding)
- [Turn transport](#turn-transport)
- [Persistence](#persistence)
- [Limits](#limits)

-----

<a id="vocabulary"></a>
## Vocabulary

| Type | Meaning |
|---|---|
| `ImPlatformId` | One messenger identity; all eight listed platforms carry adapters. |
| `ImQrCode` | A sign-in code (`image` plus `expiresAt`) the card renders while WeChat waits for the owner to scan it. |
| `ImPlatformInfo` | A platform the card lists, its required `ImFieldSpec` credentials, and whether this build ports it. |
| `ImConnectionView` | One configured connection: state (`off`, `connecting`, `ready`, `reconnecting`, `error`), account, error text, pending and approved `ImSenderView` rows. |
| `ImStatus` | The complete card snapshot: platforms, connections, and the Session workspace. |
| `ImConnectRequest` | Platform identity plus submitted field values; secret fields are written to the credential vault and never returned. |
| `ImConnectOutcome` | The account the credentials belong to, or the failure text. |
| `ImDecideSenderRequest` | Platform, platform sender id, and the owner's approve or reject decision. |
| `ImWorkspaceRequest` | New Session workspace, absolute, or empty to restore the default. |

<a id="connections-and-credentials"></a>
## Connections and credentials

`connect` validates the submitted fields through the platform adapter before it starts the transport. Non-secret fields are kept in the connection record; each secret field is stored under the credential reference `IM_<PLATFORM>_<FIELD>` and read back for a later reconnect. A connection starts only after the provider accepted its credentials, so the card never shows a configured connection that was never valid.

Adapters ship for Telegram (long polling), Discord (Gateway WebSocket and REST), Slack (Socket Mode and Web API), QQ (gateway with passive replies), DingTalk (stream mode), Feishu/Lark (protobuf long connection and REST replies), WeCom (`ws` gateway subscription), and WeChat (QR sign-in, then long polling). The adapter seam reports a QR code through `onQr` and the signed-in account through `onAccount`; the bridge exposes the code on the connection view until the adapter clears it or reports a ready transport.

`disconnect` stops polling and forgets the connection record; approved senders remain stored so a reconnect does not ask them again. After a Host restart, `autoConnect` starts every stored connection whose secrets still resolve.

<a id="senders-and-chat-binding"></a>
## Senders and chat binding

An unknown direct sender, or a group message that mentions the bot, becomes a pending sender request. Only an approved sender reaches a turn; the card applies the owner's decision through `decideSender`. In groups the adapter delivers only mentions, after stripping the bot mention from the text.

Each `${platform}:${account}:${chatId}` chat binds one deterministic `im-<hash>` Session. The first message creates the Session in the configured workspace, applies the `workspace-write` permission preset, and records the binding; later messages reuse it with an exclusive assistant-output cursor.

<a id="turn-transport"></a>
## Turn transport

A message enters the chat's serial queue with `mode: 'queue'` and a new `im:<platform>:<uuid>` request id. The bridge waits on the Session, sends the newest assistant text when the turn goes idle, answers an approval wait with a chat notice instead of sending model text, and keeps waiting across timeouts. `/stop` cancels the active turn immediately and suppresses that turn's late reply.

<a id="persistence"></a>
## Persistence

The service opens the `im` storage domain with four tables — `connections`, `senders`, `chats`, and `cursors` — plus one global slot for the Session workspace. Adapter poll cursors live in `cursors` so a restarted transport continues from the last handled update.

<a id="limits"></a>
## Limits

Only text messages are ported. Each platform has one connection at a time. A Session that needs user confirmation outside the chat stops its turn and the chat receives an approval notice; the bridge never widens its permission preset.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxim--imbridgeservice"></a>

### `ctx.im` — `ImBridgeService`

IM bridge service backing the generated `ctx.remote.im` namespace.

```ts cordis-catalog
/**
 * Report the card snapshot.
 * @returns platforms, connections, sender decisions, and the workspace.
 */
@Remote async status(): Promise<ImStatus>

/**
 * Validate, store, and start one platform connection.
 * @param request - platform and submitted fields.
 * @returns the account or the failure text.
 */
@Remote async connect(request: ImConnectRequest): Promise<ImConnectOutcome>

/**
 * Stop and forget one platform connection.
 * @param platform - platform identity.
 */
@Remote async disconnect(platform: ImPlatformId): Promise<void>

/**
 * Approve or reject one sender.
 * @param request - platform, sender, and decision.
 */
@Remote async decideSender(request: ImDecideSenderRequest): Promise<void>

/**
 * Persist the Session workspace the bridge creates IM Sessions in.
 * @param request - absolute directory, or '' to restore the default.
 * @returns whether the value was accepted.
 */
@Remote async setWorkspace(request: ImWorkspaceRequest): Promise<ImWorkspaceOutcome>
```

Source: [`packages/experimental/im/src/index.ts`](../../packages/experimental/im/src/index.ts)
<!-- END GENERATED cordis-surface -->
