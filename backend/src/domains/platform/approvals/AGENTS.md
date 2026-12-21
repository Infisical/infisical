# Approvals

"Someone has to approve this before it happens", for every product: policies, requests, their steps and decisions,
grants and break-glass. Read `src/domains/AGENTS.md` first; this file covers only what is particular to Approvals.

## How a product plugs in

- A product implements `TApprovalType` (`ce/services/dependencies.ts`) next to its own code and registers it with
  `approvals.registerType` in `server/routes/index.ts`, before `approvals.start()` seals the registry. A product with
  a scope of its own (PKI Applications) also registers a `TApprovalScope` with `registerScope`.
- A hook receives `TApprovalReads` as an argument instead of querying the approval tables. Never give a type a
  dependency on `approvals.reads` or a service of this module at construction: the module and the types it serves
  would need a wiring cycle.
- Rules about what is allowed belong in the type's hooks (`assertCanSubmit`, `assertCanReview`, `canAccess`), not in
  the product's own service, or the product's API and the generic `/v1/approval-policies/<type>/...` endpoints stop
  agreeing.
- A type whose requests feed alerts returns its outbox event from `buildEvent`, which the domain emits in the
  decision's own transaction (`ApprovalContext.emitWithin`). Don't also emit it from the product's service for a
  decision the domain made, or every alert goes out twice. Set `announcesEachStep` when the type's alerts reach the
  approvers step by step, so Requested fires again as each later step starts.
- A cap on how many policies of a type an org may hold goes in `assertWithinPolicyLimit`, counted with
  `reads.countPolicies` from the primary. It runs after the one-policy-per-scope check, so a second policy for such a
  scope is told the scope is taken rather than refused at the cap; plan gates go in `beforeCreatePolicy`.
- The generic endpoints are `registerApprovalPolicyRouter` (`router/approval-policy-router.ts`). A type's schemas,
  whether callers may open requests (`allowRequestCreation`), its request auth modes and the audit subject of a
  request live in the products, so `server/routes/v1/approval-policy-router-config.ts` passes them in as
  `TApprovalPolicyRouterConfig`; a new type adds its entry there.

## Grants

A request that completes issues its grant in three steps:

1. `prepareGrant` runs before the transaction and returns the grant's spec (window, data). It may read and refuse
   (the secret access membership check). No external call runs while the request's row is locked.
2. The transaction writes the grant with the approval.
3. `onGrantIssuedWithin(tx, ...)` runs in that same transaction, for the access the grant gives outside Approvals'
   tables (the secret access privilege, written through Access Control's `within(tx)`). Throwing rolls the approval
   back and the caller gets the error, so an approval never commits without its access. Database writes only. Call it
   at every place a grant is issued: `approveRequest`, break-glass, `createAutoApproved` and a delegated decision's
   finalize.

Deleting a privilege revokes its grant in the same transaction: Access Control calls the handler `domains.ts`
registers, which runs `approvalLifecycleService.within(tx).revokeGrantsOfDeletedPrivileges`. Both directions are the
named exception in `domains/AGENTS.md` ("Approvals and Access Control share a transaction"); read it before adding a
hook like these. `afterGrantRevoked` runs after the revoking commit. `postApprovalRoutine` runs after commit for the
approval that completes a request and must never throw; see the root `AGENTS.md` Approvals section for reporting a
failed approved action through the `reportFailure` callback the hook receives.

An approval prepares its grant only when its pre-read predicts it completes the request. If another approval lands
between that read and the lock, `CompletedConcurrentlyError` makes `approveRequest` retry once; keep that retry, or
the approver gets an error for a request that is one approval from done.

## Writes

- Request and grant saves are conditional on the status they were read with, and throw `StateConflictError` when
  another writer changed it. Never save a model you did not read in the same transaction.
- A policy save writes only `pendingChanges()`. The `updatedAt` trigger is what the auto-approval path compares to
  detect a policy edited while a request was being checked, so an unchanged save must not touch the row.
- Every path that closes a pending request (cancelled or expired) emits the closure through
  `ApprovalContext.emitWithin` in the same transaction, or the request's Slack message keeps showing it as pending.
  Code outside the module closes requests through `cancelRequest`, `approvalLifecycleService.within(tx).reapScope` /
  `reapSubject` and `expireOverdueRequests`, never by writing `approval_requests`.
- A secret change request is under revisable review (`ApprovalReviewMode.Revisable`): it is `open` or `close`, never
  `pending`, so the final-review methods (`approve`, `reject`, `cancel`, `closePending`) refuse it and the revisable
  ones (`approvalRevisableReviewService`) refuse every other request. A reviewer's later decision replaces their
  earlier one, a rejection leaves the request open and withdraws an auto-approval, and `merge` closes it; whether the
  reviews suffice is `reviewShortfall` against `liveApproversOf` at merge time, never a status. The mode has no column
  because the two modes' statuses don't overlap.
- The auto-approval linked-record lock key lives only in `data-access/approvals-locks.ts`
  (`linkedRecordLockKey`). Pods of the previous release take the same advisory locks, so never change its format or
  the lock SQL.

## Slack DMs

Approvers of a type whose `buildNotification` returns `slackDirectMessage` get a Slack DM per new request
(`approvalSlackDirectMessageService.send`, called by `ApprovalNotificationService`), stored in
`approval_request_slack_messages` (`ApprovalSlackMessageStore`). Clicks on its buttons reach
`approvalSlackDecisionService`, registered with Workflow Integrations' `slackInteractionService`, and
`approvalSlackDmResolutionConsumer` rewrites the DMs when the request closes.

- Don't change `SLACK_DECISION_BLOCK_ID`, `SlackApprovalAction` or the deny modal's ids: DMs already sent carry them,
  and Slack sends them back on every click. Don't rename the consumer (`approval-slack-dm-resolution`): the outbox keys
  delivery state on it.
- A click acts as the approver the DM was sent to, so it re-checks, in order, the request is pending, the type's
  `allowsSlackDecisions`, an accepted active org membership with the root-org rule (`isActiveOrgMember` in
  `services/helpers/`) and the blocklist, before deciding.
- A click's actor context and its audit log come through `TApprovalSlackDecisionLegacyPorts`: the top level's actor
  contexts carry the audit configuration, and the legacy writer records no IP address, where the recorder would take
  Slack's from the request.

## Delegated approval

Requests a delegated system (ServiceNow) reviews live in `delegated_approval_policies` and
`delegated_approval_requests`, behind `DelegatedApprovalPolicyStore` and `DelegatedApprovalRequestStore`. Who may opt
in and the policy constraints are in the root `AGENTS.md` Approvals section.

- A delegated request's status changes only through a `DelegatedRequestTransition` applied with
  `delegatedApprovalRequestStore.apply`, one conditional update that returns null to the writer that lost the race.
  Never read the row, change it and save it: the dispatch consumer, the decision consumer, the callback and a resend
  all write it at once, and the conditions keep them from clobbering each other.
- Lock the approval request (`approvalLifecycleService.within(tx).lockRequest`) before writing the delegated row in
  the same transaction, as `failDelegatedApprovalRequest` does; the other order deadlocks against cancel and decide.
- Don't rename the consumers (`delegated-approval-dispatch`, `delegated-approval-decision`), the event types or the
  callback event id derivation: the outbox keys delivery state on them, and pods of the previous release share it.
- Providers implement `TDelegatedApprovalProvider` as a class in `clients/<name>/client.ts`, with error mapping in
  `errors.ts` next to it, and register in the module's `DELEGATED_APPROVAL_PROVIDERS`; tests pass fakes through
  `delegatedApprovalProviders`. Both consumers read from the primary and never check the license.

**Dispatch** (`services/consumers/delegated-approval-dispatch-consumer.ts`):

- `createRequest` stamps the row with the policy's provider as `providerType`, so `(providerRequestId, providerType)`
  can be unique, and emits the dispatch event in the caller's transaction.
- The consumer calls the provider inline. Success moves the row `pending_dispatch` → `waiting_approval` and stores
  the provider's record id in `providerRequestId`.
- A transient failure sets `failed_dispatch` with a readable `statusReason` that promises a retry and returns `Retry`
  (up to `MAX_OUTBOX_ATTEMPTS`). On the last attempt (`TEvent.isFinalAttempt`) it closes the request instead: row
  `failed`, approval request `cancelled`, `Failed`.
- A bullmq `UnrecoverableError` is terminal (SITE_URL unset, app connection gone, policy no longer delegated): the row
  stays `failed_dispatch` on every attempt, since an admin can fix the cause and resend.
- A resend (`retryDispatch`, only from `failed_dispatch`) writes a new random `dispatchEventId` and emits under it in
  one transaction. The consumer marks any event whose id doesn't match delivered without calling the provider or
  touching the row, so an old event's last attempt can't close a resent request and concurrent resends call the
  provider once. A second event for an already delivered request is marked delivered too.
- A batch handles up to 10 different requests at once; one request's events stay serial.
- Cancel (`delegatedApprovalService.cancelRequest`) sets the approval request `cancelled` and the row `failed`, so a
  later callback is refused.

**Callback** (`delegatedApprovalCallbackService`, `services/delegated-callback/`, kept apart so the delegated approval
service never grows a callback branch):

- A request gets exactly one token for life: random, prefixed `inf_ext_`, issued on the first dispatch attempt and
  stored in `encryptedCallbackToken` under the SecretManager KMS key of the request's project
  (`getOrIssueCallbackToken` resolves the project from the delegated row, since the inbound route only knows that
  row). Every retry resends the same value. Never send a different one: the provider keeps the first token and can't
  be told another.
- `POST /api/v1/delegated-approvals/callback` is unauthenticated and IP rate limited. The provider sends the token in
  `Infisical-Approval-Token` and a body naming the event and its record id, but no decision. The route finds the row
  by `providerRequestId` and checks the token.
- Every refusal (unknown record id, bad or missing token, row not `waiting_approval`) gets the same neutral 403, with
  the reason in the log, and is never counted: the attempt limit closes the request, so counting refusals would let
  anyone who knows the record id cancel it (the token is 256 random bits, nothing to brute force).
- An accepted callback only emits an outbox event, and only when it wins `claimDecisionRead`, a conditional update of
  `decisionReadRequestedAt` in the emit's transaction. A repeat while a read-back is in flight gets the same 200,
  emits nothing and isn't counted.
- `callbackAttempts` counts only callbacks that start a read-back. The sixth sets the row `failed` with a readable
  `statusReason` and cancels the approval request in the claim's transaction, locking the approval request first
  (same order as decide and cancel), so the policy is freed and the UI stops offering Cancel.
- The last read-back attempt clears `decisionReadRequestedAt`. A claim whose worker died before that expires after
  `DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS` (70 minutes), so a fresh callback can start one then.
- The event's `type` is the body's event; its id is a uuid v5 of the delegated request id plus the attempt count.

**Decision** (`services/consumers/delegated-approval-decision-consumer.ts`, a thin adapter over
`DelegatedApprovalDecisionService.applyDecision` in `services/delegated-decision/`, batched like dispatch):

- A request whose requester was deleted (`requesterId` null) or left the project, directly or through a group
  (`membershipService.findProjectMemberIds`), fails before the read-back.
- `TDelegatedApprovalProvider.fetchDecision` returns `pending` or a decision with the permissions the provider holds.
  `pending` answers `Retry`; on the last attempt `Failed`, leaving the request open, clearing
  `decisionReadRequestedAt`, with a `statusReason` saying Infisical stopped checking and the callback has to be sent
  again.
- Approved and dispatched permissions are compared after `normalizeDelegatedApprovalPermissions` (set comparison:
  padding, order, duplicates and case don't count).
- Finalizing is one transaction that locks the approval request, moves the row `waiting_approval` → `approved` /
  `rejected`, writes the grant the type's `prepareGrant` specified before it and runs the type's `onGrantIssuedWithin`
  in the same transaction. A refusal there rolls the decision back and is retried like any other finalize error.
  Secret access `prepareGrant` refuses non-members on both approval paths: removing a member only reaps
  privileges that already exist, so one written later would kick in if the user were added back.
- A mismatch, a record for another request, or any other `UnrecoverableError` goes through
  `failDelegatedApprovalRequest`: row `failed` with a readable `statusReason`, approval request cancelled, no retry.
- Every outcome is audited as `ACCESS_APPROVAL_REQUEST_DELEGATED_DECISION` with the `PLATFORM` actor. Product
  notifications (the access request webhook) go through `decisionNotifiers`, never the consumer.
- ServiceNow stamps an immutable `decision` on its record before posting the callback, so the provider reads that
  field alone and ignores `state`.

## Auto-approval

The engine is `AutoApprovalService` (`services/auto-approval/`): rule validation, the request form fields, the
catalog and evaluation. Pure rules live in `models/` (`auto-approval-rules.ts`, `auto-approval-types.ts`,
`auto-approval-requester-checks.ts`), the providers that call Jira, Linear and incident.io in `clients/`, each a class
implementing `TAutoApprovalProvider` in `clients/<name>/client.ts`, the read-only tools an AI condition may call in
`clients/<name>/ai-tools.ts` (listed in `clients/auto-approval-ai-tools.ts`; the AI domain's `aiService` runs the
judge), and the API schemas in
`router/auto-approval-schemas.ts`; legacy code imports all of them from `ce/module`.

- Never change what `evaluate` stores as evidence, or the shape of the catalog, options or outcome: stored evidence
  is read back by `toAutoApprovalOutcome`, and the frontend builds rules from the catalog.
- `findByPolicyIds` and `evaluate` read the replica unless told otherwise; a caller that must see what it just wrote
  passes `readFrom: ReadFrom.Primary` to `evaluate` (secret change requests) or reads through `within(tx)`.
- Tests pass a fake registry through `autoApprovalProviders`, or a whole fake engine through `autoApprovalService`.

## Legacy ports

PAM's device posture rules (`devicePostureJudge`, `evaluateDevicePosture`), what delegated approval needs from legacy
code (`TDelegatedApprovalLegacyPorts`: decision notifiers and the platform audit log writer, built in
`services/approval-policy/delegated-approval-legacy-ports.ts`) and what a Slack decision needs from the top level
(`TApprovalSlackDecisionLegacyPorts`, `services/approval-policy/slack-decision-legacy-ports.ts`) still live outside
the domain, reached through `registerLegacyPorts` (`services/approval-policy/approvals-legacy-ports.ts`), a declared
exception to "a domain never takes legacy services". `start()` refuses to run without them. A type's
`buildAuditEvent` returns an Audit Log catalog `TAuditLogEvent`. Don't widen the ports: new behavior goes into the
domain.

## Declared exceptions

- **`projects` (id, orgId).** `ApprovalPolicyStore.removeUserStepApproversInOrgs` and `removeUserBypassersInOrgs`
  select an org's projects to find the policies a departing member is taken off, in the caller's transaction.

## Still outside the module

Only this module may name an approval table (`TableName.Approval*`, `TableName.DelegatedApproval*`):
`eslint/no-restricted-properties` in `.oxlintrc.json` refuses it everywhere else in `src/`, except migrations,
`db/schemas`, `@types/knex.d.ts` and an allowlist with a reason per file. The allowlist only shrinks. Its files are
product read models that join approval rows to their own tables (secret access and secret change policies and
requests, PAM, certificates, signers, telemetry), the grant revocation in `additional-privilege-dal.ts`, and Access
Control's `privilege-store.ts`. Add a new lookup a product needs to this module, not to its DAL.
