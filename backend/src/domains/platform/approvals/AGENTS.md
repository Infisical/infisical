# Approvals

"Someone has to approve this first", for every product: policies, requests, steps and decisions, grants and
break-glass. Read `src/domains/AGENTS.md` first; this file only covers what's special about Approvals.

`approvalsInstanceCountService` gives instance-wide secret approval policy totals.

## Plugging in a product

- Implement `TApprovalType` (`ce/services/dependencies.ts`) next to the product's code and register it with
  `approvals.registerType` in `server/routes/index.ts`, before `approvals.start()` seals the registry. Its parts:

  | Part | Answers |
  |---|---|
  | `scopes` | Where policies and requests live: `ApprovalPolicyScope.Project` and/or a `TApprovalScope` (folder, Application, signer) that says who manages and reads there. Types can share one. |
  | `policy` | Which policy a request falls under, and what a policy may contain. |
  | `approvers` | Who may still approve, how they're refused, and whether requesters may approve their own request. |
  | `decision` | Whether the request itself is still valid to approve. |
  | `outcome` | What approving does: `kind: "grant"` (access that expires or is revoked) or `kind: "action"` (something runs once). |
  | `requests`, `messages`, `features` | Optional: create/withdraw rules, notices and audit, and opt-ins (auto-approval, break-glass, Slack, external review). |

- A hook typed `RequiredHook` must be implemented or declined with `optOut("reason")`. Skipping one of those is a
  security or consistency decision, so the reason has to be in the code.
- Hooks get `TApprovalReads` as an argument. Never inject `approvals.reads` or a service of this module into a type at
  construction: that's a wiring cycle.
- Allow/deny rules go in the type, not the product's service, or the product's API and
  `/v1/approval-policies/<type>/...` stop agreeing.
- A type whose requests feed alerts returns its outbox event from `messages.event`; the domain emits it in the
  decision's transaction (`ApprovalContext.emitWithin`). Don't also emit it from the product for a decision the domain
  made, or alerts go out twice. Set `messages.announceEachStep` if alerts reach approvers step by step, so Requested
  fires per step.
- Per-org policy caps go in `policy.assertWithinLimit`, counted with `reads.countPolicies` from the primary. It runs
  after the one-policy-per-scope check, so a second policy for a taken scope hears "scope taken", not "over the cap".
  Plan gates go in `policy.assertPlanAllows`.
- The generic endpoints are `registerApprovalPolicyRouter` (`router/approval-policy-router.ts`). Schemas,
  `allowRequestCreation`, request auth modes and the request's audit subject live in the products and come in through
  `TApprovalPolicyRouterConfig` (`server/routes/v1/approval-policy-router-config.ts`); a new type adds its entry there.

## Approvers who lost access

A request keeps the approvers it was raised with, so removing or demoting one leaves them named on it.
`approvers.filterActiveApprovers` is the one answer to who still counts. The domain asks it on approve and reject
(before the lock and again under it, or a removal landing between the two still lets them decide), for the inbox and
`canReview`, before sending notices, and when a policy is saved.

- Build it with `approverAccessFilterFactory` (`services/approval-policy/approver-access-filter.ts`) when access means
  a membership. Don't add a second check in the product.
- With `tx` set, read only through a domain's `within(tx)`: any other read waits for a second pool connection while
  the request row is locked.
- Each named entry is judged on its own. Someone named only through a group that lost its access can't decide on the
  strength of an unrelated role.
- `requireCurrentPolicy` (PAM) also needs the reviewer on the scope's current policy.

`assertSameStep` makes approve and reject refuse when another reviewer advanced the request before the lock, since the
checks before the lock never saw the new step. Don't drop it.

## Grants

Completing a request of a `kind: "grant"` type issues its grant in three steps:

1. `outcome.prepare` runs before the transaction and returns the grant's spec (window, data). It can read and refuse
   (the secret access membership check). No external call ever runs while the request row is locked.
2. The transaction writes the grant along with the approval.
3. `outcome.applyInTransaction(tx, ...)` runs in that same transaction for access the grant gives outside our tables (the
   secret access privilege, via Access Control's `within(tx)`). A throw rolls the approval back, so an approval never
   commits without its access. DB writes only. Go through `applyGrantWithin` everywhere a grant is issued: `approveRequest`, break-glass,
   `createAutoApproved` and a delegated decision's finalize.

Deleting a privilege revokes its grant in the same transaction (Access Control calls the handler `domains.ts`
registers, which runs `approvalLifecycleService.within(tx).revokeGrantsOfDeletedPrivileges`). Both directions are
the named exception in `domains/AGENTS.md` ("Approvals and Access Control share a transaction"); read it before
adding a hook like these. `outcome.revokeInTransaction` ends what a grant opened (PAM's live sessions) in the
transaction that revokes it, and returns the signals to send after the commit.

An approval only prepares a grant when its pre-read predicts it completes the request. If another approval sneaks in
between that read and the lock, `CompletedConcurrentlyError` makes `approveRequest` retry once. Keep the retry, or
the approver gets an error on a request that was one approval from done.

## After approval

A `kind: "action"` type's `outcome.runAfterCommit` runs after commit (`approveRequest` for the completing approval, `createRequest` for an
auto-approved one) and must never throw. When the approved action fails, audit it and call `reportFailure`; it tells
the requester and approvers (`ApprovalNotificationEvent.ApprovedActionFailed`), minus anyone the type's
`filterActiveApprovers` drops, with wording from `messages.notification`. `outcome.onRejected` runs on rejection, on
cancellation and when the policy is deleted.

Certificate issuance and renewal (`cert-request-policy-factory.ts`) report through it too.
Read `services/certificate-request/AGENTS.md` before changing how those failures are reported.

## Writes

- Request and grant saves are conditional on the status they were read with and throw `StateConflictError` if
  someone else changed it. Never save a model you didn't read in the same transaction.
- A policy save writes only `pendingChanges()`. Auto-approval compares the `updatedAt` trigger to catch a policy edited
  mid-check, so a no-op save must not touch the row.
- Every path that closes a pending request (cancelled, expired) emits the closure through
  `ApprovalContext.emitWithin` in the same transaction, or the Slack DM keeps saying pending.
- Secret change requests use revisable review (`ApprovalReviewMode.Revisable`): `open` or `close`, never `pending`.
  The final-review methods (`approve`, `reject`, `cancel`, `closePending`) refuse them and `approvalRevisableReviewService`
  refuses everything else. A reviewer's later decision replaces their earlier one, a rejection leaves the request
  open and withdraws any auto-approval, and `merge` closes it. Whether reviews are enough is `reviewShortfall` against
  `liveApproversOf` at merge time, never a status. No column for the mode: the two modes' statuses don't overlap.
- The auto-approval linked-record lock key lives only in `data-access/approvals-locks.ts` (`linkedRecordLockKey`).
  Previous-release pods take the same advisory locks, so never change its format or the lock SQL.

## Slack DMs

Approvers get a DM per new request when the type's `messages.notification` returns `slackDirectMessage`
(`approvalSlackDirectMessageService.send`, stored in `approval_request_slack_messages`). Clicks reach
`approvalSlackDecisionService` through Workflow Integrations' `slackInteractionService` (which checks Slack's
signature), and `approvalSlackDmResolutionConsumer` rewrites the DMs when the request closes.

- A type opting in also implements `features.slack.allowsDecisions` and needs a `messageResolver` on its alert provider, or its
  DMs never leave pending.
- Don't change `SLACK_DECISION_BLOCK_ID`, `SlackApprovalAction` or the deny modal's ids: sent DMs carry them and Slack
  echoes them on every click. Don't rename the consumer (`approval-slack-dm-resolution`): the outbox keys delivery
  state on it.
- A click acts as the approver the DM went to, so it re-checks, in order: request still pending, the type's
  `features.slack.allowsDecisions`, accepted active org membership with the root-org rule (`isActiveOrgMember`), and the
  blocklist. Keep the membership check in any other way of deciding from outside a session.
- A click's actor context and audit log come through `TApprovalSlackDecisionLegacyPorts`. The legacy writer records
  no IP address (the recorder would take Slack's).

## Auto-approval

The engine is `AutoApprovalService` (`services/auto-approval/`). Pure rules are in `models/`
(`auto-approval-rules.ts`, `auto-approval-types.ts`, `auto-approval-requester-checks.ts`), the Jira, Linear and
incident.io providers in `clients/<name>/client.ts` (`TAutoApprovalProvider`), read-only AI tools in
`clients/<name>/ai-tools.ts` (listed in `clients/auto-approval-ai-tools.ts`), and API schemas in
`router/auto-approval-schemas.ts`. Legacy code imports all of it from `ce/module`.

- Never change what `evaluate` stores as evidence or the shape of the catalog, options or outcome:
  `toAutoApprovalOutcome` reads stored evidence back, and the frontend builds rules from the catalog.
- `findByPolicyIds` and `evaluate` read the replica by default. Pass `readFrom: ReadFrom.Primary` (secret change
  requests) or go through `within(tx)` when you need to see your own write.
- Secrets management only gets what `SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY` lists by hand. Secret change
  policies validate `autoApproval` with `validateConfig` and that constant, and their rule builder reads
  `GET /api/v1/approval-policies/secret-change/auto-approval/{catalog,options}` (project scope, SecretApproval
  permissions, same constant passed to `getCatalog` and `listOptions`).
- Those three also take `policyType`; a condition whose `TAutoApprovalConstraint.policyTypes` leaves it out is never
  offered or saved. PAM passes no availability, so use `policyTypes` for single-product conditions (Jira's "created
  before / after the secret change", which reads `ctx.changeRequestedAt`).
- A type gates rules per request with `features.autoApproval.allows`. A policy can have rules and no approvers: then a request
  no rule approves is refused at submission and only break-glass gets past.
- The engine adds a reuse check (`not-used-before`) to every input, answered from the policy's approved requests'
  evidence and claimed under an advisory lock. Evidence holds external data, so responses only return the outcome
  (`autoApproval`), never `autoApprovalEvidence`.
- An `ai` condition runs last, only when the rest of its rule passed and no earlier rule approved; anything but a
  clean approval falls through to the approvers. A `device-posture` condition checks the requester's device against
  the type's own posture policy (`supportsDevicePosture`) and fails closed without one. The product judges the device
  itself: `features.autoApproval.getDevice` returns the result.
- Tests pass a fake registry through `autoApprovalProviders`, or a whole fake engine through `autoApprovalService`.

**Secret change requests.** Rules only run when the opener asks
(`POST /api/v1/secret-approval-requests/:id/auto-approval`, with form fields or none), never in the secret write
endpoints, which can't wait on an external call.

- Each request is checked once: `$findAutoApprovalBlocker` refuses one that already has evidence, one a machine
  identity opened (requester and Jira assignee checks only know users), one with any rejection, and one whose
  approvers already met every step. A call refused before `evaluate` (bad or missing field) doesn't count.
- `canSubmitAutoApproval` and `policy.isAutoApprovalInputRequired` on `GET /api/v1/secret-approval-requests/:id` tell
  the UI whether to offer the check and whether it needs a field.
- The full `autoApproval` (which rules passed, AI reasoning hidden) only goes to approvers and project admins. Everyone
  else gets just `approvedAt`, and the submit response just `autoApprovedAt`.
- An approval sets `autoApprovedAt` and leaves the request `open`: merging needs no reviews but a user still merges.
  A rejecting review clears it. Since these never reach `approved`, their reuse check is
  `isAutoApprovalRecordUsed` and `recordAutoApproval` claims under the same `linkedRecordLockKey` as PAM.

## Delegated approval

Requests an external system (ServiceNow) reviews live in `delegated_approval_policies` and
`delegated_approval_requests`, behind `DelegatedApprovalPolicyStore` and `DelegatedApprovalRequestStore`.

- Only secret access policies opt in (`delegatedApproval: { type, connectionId }`);
  `assertPolicyTypeSupportsDelegatedApproval` refuses others, and secret change policies 400 instead of dropping the
  field. A delegated policy has no Infisical approvers, no break glass, no self approval, and can't be edited with
  pending requests; keep that in `assertDelegatedApprovalPolicyConstraints` when another type opts in.
- Cancel with `POST /api/v1/access-approvals/requests/:requestId/cancel-delegated-dispatch` (requester or a policy
  editor); it's the only way to close one from Infisical and to unblock the policy. Resend a `failed_dispatch` one
  with `.../retry-delegated-dispatch`.
- A new delegated type adds an arm to `TDelegatedApprovalDispatchDetails`, `features.externalReview.buildDetails`
  and a grant outcome on its type, and a decision notifier in `buildDelegatedApprovalLegacyPorts`.
  Never branch in a provider.
- Status only changes through a `DelegatedRequestTransition` applied with `delegatedApprovalRequestStore.apply`, a
  conditional update that returns null to the loser. Never read-modify-save: dispatch, decision, callback and resend
  all write the row concurrently.
- Lock the approval request (`approvalLifecycleService.within(tx).lockRequest`) before writing the delegated row, like
  `failDelegatedApprovalRequest`; the other order deadlocks against cancel and decide.
- Don't rename the consumers (`delegated-approval-dispatch`, `delegated-approval-decision`), the event types or the
  callback event id derivation: the outbox keys delivery on them and old pods share it.
- Providers are classes in `clients/<name>/client.ts` (`TDelegatedApprovalProvider`) with error mapping in
  `errors.ts`, registered in `DELEGATED_APPROVAL_PROVIDERS`; tests pass fakes via `delegatedApprovalProviders`. Both
  consumers read the primary and never check the license.

**Dispatch** (`services/consumers/delegated-approval-dispatch-consumer.ts`):

- `createRequest` stamps `providerType` (so `(providerRequestId, providerType)` can be unique) and emits the dispatch
  event in the caller's transaction.
- Success moves `pending_dispatch` → `waiting_approval` and stores `providerRequestId`.
- A transient failure sets `failed_dispatch` with a readable `statusReason` and returns `Retry` (up to
  `MAX_OUTBOX_ATTEMPTS`). On the last attempt (`isFinalAttempt`) it gives up: row `failed`, request `cancelled`,
  `Failed`.
- An `UnrecoverableError` (no SITE_URL, connection gone, policy no longer delegated) leaves `failed_dispatch` so an
  admin can fix it and resend.
- A resend (`retryDispatch`, only from `failed_dispatch`) writes a new `dispatchEventId` and emits under it in one
  transaction. Events with a stale id, or for an already delivered request, are marked delivered without calling the
  provider, so an old event can't close a resent request and concurrent resends call the provider once.
- Batches handle up to 10 requests at once; one request's events stay serial.

**Callback** (`services/delegated-callback/`, kept separate so the delegated service never grows a callback branch):

- One token per request, forever: random, `inf_ext_` prefix, issued on the first dispatch, stored in
  `encryptedCallbackToken` under the project's SecretManager KMS key (`getOrIssueCallbackToken` finds the project
  from the delegated row). Every retry resends the same one; the provider keeps the first and can't be told another.
- `POST /api/v1/delegated-approvals/callback` is unauthenticated and IP rate limited. The provider sends the token in
  `Infisical-Approval-Token` and a body with the event and record id, no decision. The route looks the row up by
  `providerRequestId` and checks the token.
- Every refusal (unknown record, bad token, not `waiting_approval`) gets the same neutral 403, logged and never
  counted: counting would let anyone who knows the record id burn the limit and cancel it (the token is 256 random
  bits, nothing to brute force).
- An accepted callback only emits an event, and only if it wins `claimDecisionRead` (conditional update of
  `decisionReadRequestedAt`). Repeats while a read-back is in flight get 200, emit nothing and aren't counted.
- `callbackAttempts` counts only callbacks that start a read-back. The sixth fails the row and cancels the request in
  the claim's transaction, locking the approval request first (same order as decide and cancel).
- The last read-back attempt clears `decisionReadRequestedAt`; a claim whose worker died expires after
  `DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS` (70 min).
- Event `type` is the body's event; the id is a uuid v5 of the delegated request id plus the attempt count.

**Decision** (`services/consumers/delegated-approval-decision-consumer.ts`, a thin adapter over
`DelegatedApprovalDecisionService.applyDecision`, batched like dispatch):

- A requester who was deleted or left the project (directly or via a group, `membershipService.findProjectMemberIds`)
  fails the request before the read-back.
- `fetchDecision` returns `pending` or a decision with the provider's permissions. `pending` is `Retry`; on the last
  attempt it's `Failed` with the request left open, `decisionReadRequestedAt` cleared and a `statusReason` asking for
  the callback again.
- Approved vs dispatched permissions are compared after `normalizeDelegatedApprovalPermissions` (as sets: padding,
  order, duplicates and case don't matter).
- Finalizing is one transaction: lock the approval request, move `waiting_approval` → `approved` / `rejected`, write
  the grant from `outcome.prepare`, run `outcome.applyInTransaction`. A refusal rolls back and retries like any finalize error.
  Secret access's `prepare` refuses non-members on both paths, since a member removal only reaps privileges that
  already exist.
- A mismatch, a record for another request, or any other `UnrecoverableError` goes through
  `failDelegatedApprovalRequest`: row `failed`, request cancelled, no retry.
- Every outcome is audited as `ACCESS_APPROVAL_REQUEST_DELEGATED_DECISION` with the `PLATFORM` actor. Product
  notifications go through `decisionNotifiers`, never the consumer.
- ServiceNow stamps an immutable `decision` on its record before calling back, so the provider reads only that and
  ignores `state`.

## Legacy ports

What delegated approval needs from legacy code (`TDelegatedApprovalLegacyPorts`, `services/approval-policy/delegated-approval-legacy-ports.ts`) and what Slack
decisions need (`TApprovalSlackDecisionLegacyPorts`, `services/approval-policy/slack-decision-legacy-ports.ts`) still
live outside, reached through `registerLegacyPorts` (`services/approval-policy/approvals-legacy-ports.ts`). That's a
declared exception to "a domain never takes legacy services", and `start()` refuses to run without them. Don't widen
the ports: new behavior goes in the domain.

## Declared exceptions

- **`projects` (id, orgId).** `ApprovalPolicyStore.removeUserStepApproversInOrgs` and `removeUserBypassersInOrgs`
  read an org's projects to find the policies a departing member comes off, in the caller's transaction.

## Approval tables outside the module

Only this module may name an approval table (`TableName.Approval*`, `TableName.DelegatedApproval*`).
`eslint/no-restricted-properties` in `.oxlintrc.json` enforces it everywhere else in `src/`, except migrations,
`db/schemas`, `@types/knex.d.ts` and a per-file allowlist with reasons. The allowlist only shrinks: it's product read
models that join approval rows (secret access and change, PAM, certificates, signers, telemetry), the grant
revocation in `additional-privilege-dal.ts`, and Access Control's `privilege-store.ts`. Put new lookups here, not in a
product DAL.
