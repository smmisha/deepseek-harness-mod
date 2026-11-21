「浏览器控制」为每个 Session 打开一个 Chrome 窗口，并给智能体操作页面的工具：跳转、点击、输入文本、读取页面快照，以及查看控制台与网络活动。

系统中必须已安装 Google Chrome。组合包随安装携带固定版本的 Chrome DevTools MCP 服务器，因此启用时不会下载任何内容，也不会改用其他浏览器引擎。

组合包的 profile 层会启动一个可见的 Chrome 窗口（`mode: launch`、`headless: false`）。profile 可以覆盖 provider 配置：`headless: true` 不显示窗口，`executablePath` 指定另一份 Chrome 可执行文件，`mode: attach` 配 `endpoint` 则连接单独启动的浏览器，例如 `http://127.0.0.1:9222`。
