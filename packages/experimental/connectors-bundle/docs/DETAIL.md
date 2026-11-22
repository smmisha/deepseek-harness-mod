The bundle adds a **Connectors (MCP)** card to the Plugins page. It lists every MCP server the Host manages, with its transport and live state: connected servers show their tool count, disabled entries show as off, and a failed entry shows the diagnostic the manager recorded.

Each row offers **Restart** and **Probe**. Restart rebuilds the server from its current entry with a fresh reconnect budget. Probe connects once, lists the advertised tools, and closes without touching the running instance; a disabled entry can be probed too. The **Enabled** switch writes `servers.<name>.enabled`, so switching it off unmounts the instance while keeping the entry.

**Add** opens a form for one server. It asks for a unique name and either stdio (`command`, one argument per line, `KEY=VALUE` environment lines, working directory) or streamable-http (`url` and `Name: value` headers). Secrets belong in `${credential:NAME}` references; the form refuses a duplicate or malformed name and a missing command or URL before writing.

**Delete** removes only entries the user layer added. A server composed by the profile is marked **Inherited** and can be disabled but not deleted. Secret values are never displayed: environment-variable and header lists show their names only. The manager itself is already part of the Web and Desktop profiles, so the bundle only inserts the card's client row.
