---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-21-reasoning-limit

English | [中文](2026-11-21-reasoning-limit.zh.md)

## Summary

Add the `reasoning-limit` turn ending: a configured reasoning ceiling stops a model call and closes its turn.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Additive union variant. A writer emits it only when the `agent-loop` entry configures `maxReasoningSeconds` or `maxReasoningTokens`, both defaulting to 0, so an unchanged configuration produces byte-identical logs. Readers treat `turn/end.reason` as a JSON payload and preserve unknown variants; consumers switch on `kind`, and every current consumer (ACP stop reason, session-query text, compaction, Chat turn rows) matches known kinds or handles an unknown one conservatively, so an older reader sees a turn that is neither `completed` nor a `max-tokens` truncation without misreading the recorded content. The stopped call's assistant prefix uses the existing `interrupted: true` representation, so the model-visible transcript stays intact. No required field, discriminator, or event is added.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/core/agent-loop: 526 tests passed, 1 skipped, including the 9 new tests/reasoning-limit.spec.ts cases; its per-file coverage is 100% statements, branches, functions, and lines. pnpm exec vitest run packages/core/session: 639 tests passed. pnpm run verify-type-equiv: 589 type-equiv blocks match source structure and JSDoc.

<a id="dev-note"></a>
## Dev Note

None.
