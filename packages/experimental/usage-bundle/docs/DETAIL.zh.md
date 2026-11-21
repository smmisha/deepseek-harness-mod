启用组合包会在设置中增加 **用量** 页。它读取磁盘上已有的 Session 日志，显示 DeepSeek 账户余额、按天和按模型的 token 用量，以及可选的 5 小时、每周和每月滚动预算。

组合包以插件默认值插入 `usage` 行：账本文件为 `usage-ledger.json`，余额通过 `DEEPSEEK_API_KEY` 读取 `https://api.deepseek.com`，在页面上添加之前不设任何预算。预算只发出警告，从不阻止请求。

profile 可以覆盖该行配置，例如更换 `deepseek.apiKeyEnv` 或 `baseURL`。页面及其数字属于[该包](../../usage/README.zh.md)。
