The bundle adds a **Messengers (IM)** card to the Plugins page and the Host bridge behind it. The card lists Telegram, WeChat, Feishu/Lark, DingTalk, WeCom, QQ, Discord, and Slack. Telegram (long polling), Discord (Gateway WebSocket and REST), Slack (Socket Mode and Web API), QQ (gateway with passive replies), and DingTalk (stream mode) are connectable; WeChat, Feishu/Lark, and WeCom carry a **Soon** tag.

**Connect** on Telegram asks for the BotFather token. The Host validates it with `getMe`, stores it only in the credential vault, and starts long polling. The card shows the account and the transport state: ready, reconnecting, or the error the adapter reported. **Disconnect** stops polling and removes the connection.

An unknown sender who writes to the bot becomes a **request** in the card: **Approve** lets that person talk to the bridge, **Reject** removes the request. In groups the bridge answers only when the message mentions the bot.

Every external chat gets one harness Session in the workspace shown on the card (default `<dsh home>/im/workspace`). The Session runs with the `workspace-write` permission preset regardless of the user's own default, so unattended IM turns stay inside that directory; anything requiring approval stops the turn and the chat receives "Approval needed in the app". Messages of one chat run strictly in order, and `/stop` cancels the active turn.

Replies are chunked to the platform limit (Telegram HTML with a plain-text fallback), retried with a growing pause on transient failures, and a permanent 4xx refusal marks the connection's send state as an error.
