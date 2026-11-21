Browser control opens one Chrome window per Session and gives the agent tools to work with pages: navigate, click, type, read page snapshots, and inspect console and network activity.

Google Chrome must already be installed. The bundle ships the pinned Chrome DevTools MCP server with the installation, so enabling it downloads nothing and no other browser engine is selected.

The bundle's profile layer launches a visible Chrome window (`mode: launch`, `headless: false`). A profile can override the provider configuration: `headless: true` runs without a window, `executablePath` names another Chrome executable, and `mode: attach` with `endpoint` attaches to a browser started separately, for example `http://127.0.0.1:9222`.
