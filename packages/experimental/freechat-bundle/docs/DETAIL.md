> **Risk warning.** Free web chat automates `chat.deepseek.com`. This may violate DeepSeek's terms of service: DeepSeek can restrict or block the web account used for the bridge. Enable and use it only if you accept that risk. For production or shared distributions, prefer the official `DeepSeek Account` or API-key routes.

The bundle mounts the free web chat bridge and declares one provider route over the proxy it starts. The route appears in the model picker as **Free web chat**, with the `deepseek-web-chat` and `deepseek-web-reasoner` models.

In DSH Desktop, the bridge drives the embedded **Chat** tab. Open that tab once, sign in at `https://chat.deepseek.com/`, then switch back to Harness; the signed-in guest stays attached and no separate Chrome window is needed. In Web or other deployments, the bridge instead drives a Chromium tab through the DevTools protocol: start Chrome with `--remote-debugging-port=9222` and open `https://chat.deepseek.com/`.

`FREECHAT_TOKEN` must be set to the same value as `server.token`; the proxy listens on `127.0.0.1:8788` and answers `401` for any other bearer token.

The bundle inserts two rows: `freechat` (proxy, thread memory, rotation) and `llm-pi-ai-free-web` (the `openai-completions` route). A profile can override either row's `config`; the shipped values follow `cordis.patch.example.yml` in the package. A profile that already inserts `freechat` itself must turn that row into an override before enabling the bundle.
