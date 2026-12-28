# AI domain

The org's AI model and every call AI features make to it. Owns the org AI config endpoints
(`/api/v1/organization/ai-config`: pick an Anthropic connection and a model it offers, or turn AI off), the judge
(`aiService.runJudge`), structured answers (`aiService.generateStructuredOutput`), `TAiTool` and `UntrustedData`.

**The AI columns on `organizations` only go through `organizationsService.findAiSettings` / `updateAiSettings`.** This
domain has no table and never queries `organizations` itself.

Depends on Organizations, App Connections (`connectionAccessService`) and, for its router, Audit Log Core, so none of those
can import it. Callers (audit log search, auto-approval) use `aiService`; `orgAiConfigService` is just the
permission-checked admin side behind the router.

**This domain doesn't know which tools a feature offers.** Callers build `TAiTool[]` from connections they already
loaded and authorized and pass them to `runJudge`. Auto-approval does that in
`services/approval-policy/auto-approval/auto-approval-ai-tools.ts`, which is where a new app connection becomes usable
as AI context. Tools are read-only.

## Rules

- **Requester text and tool results are untrusted.** They reach the model only through `UntrustedData`, never the
  system prompt. Keep `generateStructuredOutput`'s system prompt static, since it's cached. The judge's system prompt
  holds the admin's instructions on purpose; don't move them into the user turn.
- **The judge answers through `submit_decision` with `tool_choice: auto`.** Thinking models reject a forced tool. No
  `submit_decision` call means no approval.
- **`runJudge` never throws.** Failures come back as `error` with `approve: false`, so callers fall through to human
  approvers. `generateStructuredOutput` throws user-readable errors instead.
- **Prompts, tool names, limits and timeouts are behavior.** Only change them on purpose; tests pin the prompts.
- Test with `buildAi`, `FakeAiService` and `FakeAiModelClient` from `ce/testing/`, not hand-rolled mocks.
