「浏览器控制」为每个 Session 打开一个 Chrome 窗口，并给智能体操作页面的工具：跳转、点击、输入文本、读取页面快照，以及查看控制台与网络活动。

系统中必须已安装 Google Chrome。组合包随安装携带固定版本的 Chrome DevTools MCP 服务器，因此启用时不会下载任何内容，也不会改用其他浏览器引擎。

组合包的 profile 层会启动一个可见的 Chrome 窗口（`mode: launch`、`headless: false`）。profile 可以覆盖 provider 配置：`headless: true` 不显示窗口，`executablePath` 指定另一份 Chrome 可执行文件，`mode: attach` 配 `endpoint` 连接单独启动的浏览器，例如 `http://127.0.0.1:9222`。

## 浏览器权限

组合包还会插入权限服务及其卡片。导航与读取工具（`navigate_page`、`new_page`、`select_page`、`take_snapshot`、`take_screenshot`、控制台与网络检查以及 MCP 资源读取）始终运行。其余浏览器工具会被归类为页面操作（`click`、`fill`、`fill_form`、`press_key`、`hover`）、上传（`upload_file`）、下载（`download_file`）或脚本（`evaluate_script`），并需要当前站点的匹配授权。

授权包含 `*`、主机名或 `*.主机名`、一个或多个操作以及有效期：1 小时、今天、7 天或永久。普通主机名与 `*.后缀` 匹配子域；`*.后缀` 不匹配裸域。最多保存 50 条授权；过期授权会被清理。守卫从该 Session 最近一次 `navigate_page` 或 `new_page` 调用读取当前站点。没有匹配授权时，它会向批准应答方请求一次性决定；只有 `allowed-once` 会继续，任何拒绝都会以 `Nothing was done: the browser action is not permitted.` 使工具调用失败。

仅凭 MCP 工具名与参数无法可靠识别支付：守卫只会拒绝字符串参数看起来像支付详情（卡号、CVV、IBAN、结算等）的调用。通过不透明页面点击发起的支付仍属于调用者的页面授权范围。
