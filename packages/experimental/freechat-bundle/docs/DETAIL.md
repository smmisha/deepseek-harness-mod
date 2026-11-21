The bundle mounts the free web chat bridge and declares one provider route over the proxy it starts. The route appears in the model picker as **Free web chat**, with the `deepseek-web-chat` and `deepseek-web-reasoner` models.

The bridge drives a signed-in Chrome tab through the DevTools protocol: start Chrome with `--remote-debugging-port=9222` and open `https://chat.deepseek.com/`. `FREECHAT_TOKEN` must be set to the same value as `server.token`; the proxy listens on `127.0.0.1:8788` and answers `401` for any other bearer token.

The bundle inserts two rows: `freechat` (proxy, thread memory, rotation) and `llm-pi-ai-free-web` (the `openai-completions` route). A profile can override either row's `config`; the shipped values follow `cordis.patch.example.yml` in the package. A profile that already inserts `freechat` itself must turn that row into an override before enabling the bundle.
