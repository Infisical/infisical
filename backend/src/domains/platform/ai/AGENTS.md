# AI domain

The organization's AI model and the calls every AI feature makes to it. Owns the org AI config use cases (get, set and
clear the org's Anthropic connection and model ID, checking the model is one the connection offers;
`/api/v1/organization/ai-config`), the AI judge (`aiService.runJudge`), structured answers
(`aiService.generateStructuredOutput`), the tool contract `TAiTool` and `UntrustedData`.

**The AI columns on `organizations` are read and written only through `organizationsService.findAiSettings` and
`updateAiSettings`.** This domain has no table of its own and never queries `organizations`.

Depends on Organizations (permissions, the org row), App Connections (`connectionAccessService` for the Anthropic
connection and its client) and, for its router, Audit Log (`TOrgAiConfigRouterDeps`), so none of those may import it.
Its callers (audit log search, auto-approval) take `aiService` from `AiModule`; `orgAiConfigService` holds only the
permission-checked admin use cases behind the router.

**The AI domain does not know which tools a feature offers.** The caller builds the `TAiTool[]` the judge may call from
connections it already loaded and authorized, and passes them to `runJudge`. Auto-approval does this in
`services/approval-policy/auto-approval/auto-approval-ai-tools.ts`, which is where a new app connection becomes usable
as AI context. Tools are read-only.

## Rules

- **Requester text and tool results are untrusted.** They go to the model only through `UntrustedData` (JSON with `<`
  escaped, wrapped in `<request>`), never into the system prompt. Keep `generateStructuredOutput`'s system prompt
  static, since it is cached. The judge's system prompt holds the admin's instructions on purpose, apart from the
  untrusted request; never move them into the user turn.
- **The judge answers through `submit_decision`, with `tool_choice` left at `auto`.** Thinking models reject a forced
  tool. A reply without a `submit_decision` call does not approve.
- **`runJudge` never throws.** Any failure comes back in the result's `error` with `approve: false`, so a caller falls
  through to its human approvers. `generateStructuredOutput` throws user-readable errors instead.
- **Prompts, tool names, limits and timeouts are behavior.** Change them only on purpose; tests pin the prompts.
- Tests use `FakeAiService` and `FakeAiModelClient` from `ce/testing/`, not hand-rolled mocks.
