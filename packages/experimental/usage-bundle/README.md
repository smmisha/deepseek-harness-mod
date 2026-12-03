---
description: "Enable the Usage settings page: daily and per-model token statistics, rolling budgets, and the DeepSeek balance."
kind: "package-bundle"
---

# @deepseek-ai/dsh-usage-bundle

English | [中文](README.zh.md)

## Summary

Enable the Usage section in Settings. The bundle mounts the token-usage plugin, which reads the Session logs already on disk, adds daily and per-model token statistics, optional rolling budgets for five hours, a week, and a month, and the DeepSeek account balance. It ships switched off and appears in the Experimental plugins list. Budgets only warn; requests are never blocked.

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

In Web or Desktop, open **Plugins**, then **Experimental plugins → More**, and switch on **Token usage**. An enabled bundle also appears in the main plugin list; switching it off returns it to the Experimental plugins list only.

While the plugin is loaded, Settings shows the **Usage** section. On first open it reads the existing Session logs, so previous usage appears without a restart. The DeepSeek balance uses the same `DEEPSEEK_API_KEY` the DeepSeek route already uses; other providers show usage only because they publish no balance API. Budgets are optional and edited on the page: a bar turns yellow at 80% and red at 100%, and a notice appears once per crossed threshold. Requests are never blocked.

The bundle inserts the `usage` row with the plugin defaults, so no configuration is needed. A profile can override the row for a different ledger file, balance credential, or base URL. Every number is estimated from the logs rather than taken from a provider bill.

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

[`cordis.patch.yml`](cordis.patch.yml) inserts `usage` mounting `@deepseek-ai/dsh-usage` with its defaults; the plugin owns the ledger, the balance reader, the settings page, and their lifecycle. Later profile patches can override the row's `config`. Disabling the bundle removes the row and the page. The Usage page is the package's Client half; the Host service is [`@deepseek-ai/dsh-usage`](../usage/README.md).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Token usage](../usage/README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as the Usage page reads Session logs and the account balance without contributing prompt or tool content.

#### KV Cache effect

No direct effect; the bundle adds no request content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Budgets warn and never block** — a provider budget cannot prevent a request; it only colors the bar and shows a notice once per crossed threshold.
- **Balance needs the DeepSeek credential** — other providers publish no balance API, so they show usage only.
- **Numbers are estimates** — the page sums the Session logs rather than a provider bill; retries, cache accounting, and provider-side rounding can differ.
- **Settings page only** — the section appears in Web and Desktop; CLI and headless profiles have no page, though the plugin row can still load.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
