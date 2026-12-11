Browser control opens one Chrome window per Session and gives the agent tools to work with pages: navigate, click, type, read page snapshots, and inspect console and network activity.

Google Chrome must already be installed. The bundle ships the pinned Chrome DevTools MCP server with the installation, so enabling it downloads nothing and no other browser engine is selected.

The bundle's profile layer launches a visible Chrome window (`mode: launch`, `headless: false`). A profile can override the provider configuration: `headless: true` runs without a window, `executablePath` names another Chrome executable, and `mode: attach` with `endpoint` attaches to a browser started separately, for example `http://127.0.0.1:9222`.

## Browser permissions

The bundle also inserts the permission service and its card. Navigation and reading tools (`navigate_page`, `new_page`, `select_page`, `take_snapshot`, `take_screenshot`, console and network inspection, and MCP resource reads) always run. Every other browser tool is classified as a page action (`click`, `fill`, `fill_form`, `press_key`, `hover`), an upload (`upload_file`), a download (`download_file`), or a script (`evaluate_script`), and needs a matching grant for the current site.

A grant names `*`, a hostname, or `*.hostname`, one or more actions, and an expiry: 1 hour, today, 7 days, or forever. Plain hostnames and `*.suffix` match subdomains; `*.suffix` does not match the apex. At most 50 grants are stored; expired grants are pruned. The guard reads the current site from the most recent `navigate_page` or `new_page` call for that Session. Without a matching grant it asks the approval answerer for a one-shot decision; only `allowed-once` proceeds, and any refusal fails the tool call with `Nothing was done: the browser action is not permitted.`

Payments cannot be identified reliably from MCP tool names and arguments: the guard only refuses calls whose string arguments look like payment details (card number, CVV, IBAN, checkout, and similar terms). A payment reached through an opaque page click remains inside the caller's page grant.
