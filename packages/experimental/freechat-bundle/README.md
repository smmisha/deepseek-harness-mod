---
description: "Enable the free DeepSeek web chat as a local OpenAI-compatible route with thread memory and a tool bridge."
kind: "package-bundle"
---

# @deepseek-ai/dsh-freechat-bundle

English | [中文](README.zh.md)

## Summary

Enable the free web chat from Plugins. The bundle mounts the free-chat bridge and declares one `openai-completions` provider route over the local proxy it starts. Each Session talks to a signed-in DeepSeek web chat through the Desktop's embedded Chat tab, or through a Chrome tab in other deployments; the bridge keeps thread memory, rotates web conversations, and turns the page's text tool calls into native tool calls. It ships switched off and appears in the Experimental plugins list. A DeepSeek web account and `FREECHAT_TOKEN` are required; Desktop needs no separate Chrome.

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

In Web or Desktop, open **Plugins**, then **Experimental plugins → More**, and switch on **Free web chat**. An enabled bundle also appears in the main plugin list; switching it off returns it to the Experimental plugins list only.

In Desktop, open the **Chat** tab and sign in at `https://chat.deepseek.com/`; the bridge drives that embedded tab, so no separate Chrome window is needed. In other deployments, start Chrome with `--remote-debugging-port=9222` and sign in there. Set `FREECHAT_TOKEN` in the environment or `.env` to the proxy token: the shipped configuration reads the value from that variable and the round-tripped OpenAI client sends it as the bearer token. The proxy listens on `127.0.0.1:8788`; the route appears in the model picker as **Free web chat** with the `deepseek-web-chat` and `deepseek-web-reasoner` models.

The bridge keeps per-thread memory under `.freechat` and reads MCP connectors from `mcp.servers.json`. A profile can override either inserted row for another port, storage directory, connector file, or browser endpoint. A profile that already inserts the `freechat` row must turn that row into an override with the same `config` before enabling the bundle, or both layers declare the same id.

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

[`cordis.patch.yml`](cordis.patch.yml) inserts two rows: `freechat` mounts [`@deepseek-ai/dsh-freechat`](../freechat/README.md), which owns the local proxy, durable thread memory, rotation planning, and the tool bridge; `llm-pi-ai-free-web` mounts [`@deepseek-ai/dsh-llm-pi-ai`](../../llm/llm-pi-ai/README.md) with one `openai-completions` provider named `free-web`. Later profile patches can override either row's `config`. Disabling the bundle removes both rows, stops the proxy, and withdraws the route. The shipped values follow the package's `cordis.patch.example.yml`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Free web chat bridge](../freechat/README.md)
- [OpenAI-compatible provider](../../llm/llm-pi-ai/README.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the free web chat bridge and its provider route, which own request content, tool rendering, and results.

#### KV Cache effect

The route adds its provider and model entries and the bridge adds its instructions to the request prefix; enabling or disabling the bundle changes cache identity for later requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A DeepSeek web account is required** — the bridge drives the site's own signed-in page; there is no anonymous mode.
- **Automating the web chat can restrict the account** — DeepSeek may limit or block the web account used for this bridge. The Plugins page shows this warning; enable it only if you accept that risk.
- **Desktop embeds the Chat tab** — sign in there once; other deployments must start Chrome with `--remote-debugging-port=9222` and sign in at `https://chat.deepseek.com/`.
- **The proxy token comes from the environment** — `FREECHAT_TOKEN` must match `server.token`; any other bearer token receives `401`.
- **Tool calls are best-effort** — the free page cannot emit `tool_calls`, so offered schemas are rendered into the prompt and parsed back from text blocks; a malformed block becomes a failed tool result rather than a native call.
- **One conversation at a time** — a web chat holds one session, so rotation replays a compacted preamble; long sessions lose detail that does not fit the replay tail.
- **A profile row is not converted automatically** — an existing profile `insert` with `id: freechat` must become an override before the bundle is enabled.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
