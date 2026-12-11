---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-21-reasoning-limit

[English](2026-11-21-reasoning-limit.md) | 中文

## 概述

新增 `reasoning-limit` 轮次结束原因：配置的推理上限会停止一次模型调用并结束其轮次。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-21-reasoning-limit
baseline: false
changes:
  - root: "event:turn/end"
    previous: "2026-11-18-graceful-stop"
    after: "2f9ff1da14142127e6d96d387e8c76f1ce6a8f75d9be899338c782e89e794025"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

这是新增的 union 变体。仅当 `agent-loop` 配置了 `maxReasoningSeconds` 或 `maxReasoningTokens` 时写入方才会产生它，二者默认均为 0，因此未改动的配置生成完全相同的日志。读取方把 `turn/end.reason` 作为 JSON 负载保存，未知变体会原样保留；消费方按 `kind` 分支，当前的核心消费方（ACP 停止原因、session-query 文本、压缩、Chat 轮次行）要么匹配已知原因，要么对未知原因保守处理，因此旧读取方只会看到一个既非 `completed` 也非 `max-tokens` 截断的轮次，不会误读已记录的内容。被停止调用的 assistant 前缀沿用既有的 `interrupted: true` 表示，模型可见的 transcript 保持不变。没有新增必填字段、判别字段或事件。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/core/agent-loop：526 个测试通过，1 个跳过，包括 tests/reasoning-limit.spec.ts 的 9 个新用例；其逐文件覆盖率为语句、分支、函数和行均 100%。pnpm exec vitest run packages/core/session：639 个测试通过。pnpm run verify-type-equiv：589 个 type-equiv 代码块与源码结构及 JSDoc 一致。

<a id="dev-note"></a>
## 开发备注

无。
