The bundle adds a **Connectors (MCP)** card to the Plugins page. It lists every MCP server the Host manages, with its transport and live state: connected servers show their tool count, disabled entries show as off, and a failed entry shows the diagnostic the manager recorded.

Each row offers **Restart** and **Probe**. Restart rebuilds the server from its current entry with a fresh reconnect budget. Probe connects once, lists the advertised tools, and closes without touching the running instance; a disabled entry can be probed too. The **Enabled** switch writes `servers.<name>.enabled` in the `mcp-manager` settings document, so switching it off unmounts the instance while keeping the entry.

Secret values are never displayed: environment-variable and header lists show their names only. The card writes nothing except the enabled flag; server commands, URLs, and credentials stay in the settings document and its credential templates.

The manager itself is already part of the Web and Desktop profiles, so the bundle only inserts the card's client row. A profile can mount the same row without the bundle when it wants the card permanently.
