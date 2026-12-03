Enabling the bundle adds the **Usage** section to Settings. It reads the Session logs already on disk and shows the DeepSeek account balance, daily and per-model token usage, and optional rolling budgets for five hours, a week, and a month.

The bundle inserts the `usage` row with the plugin defaults: the ledger file is `usage-ledger.json`, the balance reads `DEEPSEEK_API_KEY` against `https://api.deepseek.com`, and no budgets are set until you add them on the page. Budgets only warn; requests are never blocked.

A profile can override the row configuration, for example a different `deepseek.apiKeyEnv` or `baseURL`. The page and its numbers belong to [the package](../../usage/README.md).
