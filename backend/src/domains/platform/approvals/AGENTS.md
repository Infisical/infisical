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
- The generic endpoints are `registerApprovalPolicyRouter` (`router/approval-policy-router.ts`). A type's schemas,
  whether callers may open requests (`allowRequestCreation`), its request auth modes and the audit subject of a
  request live in the products, so `server/routes/v1/approval-policy-router-config.ts` passes them in as
  `TApprovalPolicyRouterConfig`; a new type adds its entry there.

## Grants

A request that completes issues its grant in three steps, so no external call runs while the request's row is
locked:

1. `prepareGrant` runs before the transaction and returns the grant's spec (window, data). It may read and refuse
   (the secret access membership check).
2. The transaction writes the grant with the approval.
3. `afterGrantIssued` runs after commit (the secret access privilege, written in its own transaction and idempotent).
   It must never throw past its own logging: the approval already committed.

`afterGrantRevoked` likewise runs after the revoking commit. `postApprovalRoutine` runs after commit for the approval
that completes a request and must never throw; see the root `AGENTS.md` Approvals section for reporting a failed
approved action through `notifyApprovedActionFailed`.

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
(`approvalSlackDirectMessageService.send`, called by the legacy notifier), stored in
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

Requests a delegated approval system (ServiceNow) reviews live in `delegated_approval_policies` and
`delegated_approval_requests`, behind `DelegatedApprovalPolicyStore` and `DelegatedApprovalRequestStore`; the root
`AGENTS.md` Approvals section has the product rules.

- A delegated request's status changes only through a `DelegatedRequestTransition` applied with
  `delegatedApprovalRequestStore.apply`, one conditional update that returns null to the writer that lost the race.
  Never read the row, change it and save it: the dispatch consumer, the decision consumer, the callback and a resend
  all write it concurrently, and the conditions are what keep them from overwriting each other.
- Lock the approval request (`approvalLifecycleService.within(tx).lockRequest`) before writing the delegated row in
  the same transaction, as `failDelegatedApprovalRequest` does; the other order deadlocks against cancel and decide.
- Don't rename the consumers (`delegated-approval-dispatch`, `delegated-approval-decision`), the event types or the
  callback event id derivation: the outbox keys delivery state on them, and pods of the previous release share it.
- Providers implement `TDelegatedApprovalProvider` under `clients/<name>/` and register in the module's
  `DELEGATED_APPROVAL_PROVIDERS`; tests pass fakes through `delegatedApprovalProviders`.

## Auto-approval

The engine is `AutoApprovalService` (`services/auto-approval/`): rule validation, the request form fields, the
catalog and evaluation. Pure rules live in `models/` (`auto-approval-rules.ts`, `auto-approval-types.ts`,
`auto-approval-requester-checks.ts`), the providers that call Jira, Linear and incident.io in `clients/`, and the API
schemas in `router/auto-approval-schemas.ts`; legacy code imports all of them from `ce/module`.

- Never change what `evaluate` stores as evidence, or the shape of the catalog, options or outcome: stored evidence
  is read back by `toAutoApprovalOutcome`, and the frontend builds rules from the catalog.
- `findByPolicyIds` and `evaluate` read the replica unless told otherwise; a caller that must see what it just wrote
  passes `readFrom: ReadFrom.Primary` to `evaluate` (secret change requests) or reads through `within(tx)`.
- Tests pass a fake registry through `autoApprovalProviders`, or a whole fake engine through `autoApprovalService`.

## Legacy ports

The AI judge (`aiJudge`: the organization's model and `runJudge`, with its prompts and tool contract, in
`services/ai/`), PAM's device posture rules (`devicePostureJudge`, `evaluateDevicePosture`), approval notifications
(`TApprovalNotifier`) and what delegated approval needs from legacy code (`TDelegatedApprovalLegacyPorts`: dispatch
details builders, decision notifiers, the project membership check and the platform audit log writer, built in
`services/approval-policy/delegated-approval-legacy-ports.ts`) and what a Slack decision needs from the top level
(`TApprovalSlackDecisionLegacyPorts`, `services/approval-policy/slack-decision-legacy-ports.ts`) still live outside
the domain, reached through `registerLegacyPorts` (`services/approval-policy/approvals-legacy-ports.ts`), a declared
exception to "a domain never takes legacy services". `start()` refuses to run without them. Audit events cross the
module as `unknown`; the generic router casts them to the Audit Log catalog's `TAuditLogEvent`, and
`services/approval-policy/approvals-legacy-shapes.ts` names them again for the legacy routes that log them. Don't widen the ports: new behavior goes into the domain.

## Declared exceptions

- **`projects` (id, orgId).** `ApprovalPolicyStore.removeUserStepApproversInOrgs` and `removeUserBypassersInOrgs`
  select an org's projects to find the policies a departing member is taken off, in the caller's transaction.

## Still outside the module

Only this module may name an approval table (`TableName.Approval*`, `TableName.DelegatedApproval*`):
`eslint/no-restricted-properties` in `.oxlintrc.json` refuses it everywhere else in `src/`, except migrations,
`db/schemas`, `@types/knex.d.ts` and an allowlist with a reason per file. The allowlist only shrinks. Its files are
product read models that join approval rows to their own tables (secret access and secret change policies and
requests, PAM, certificates, signers, telemetry), the grant revocation in `additional-privilege-dal.ts`, and Access
Control's `privilege-store.ts`. The follow-up that stores each product's `subjectId` on approval requests moves
their lookups onto reads of this module; until then, add a lookup a product needs here rather than to its DAL.

`services/approval-policy/approval-request-dal.ts` is left only for `certificateService` replacing a stuck pending
request: it closes that request without a closure event, and `closePendingRequest` would emit one. Moving it is a
behavior change, decided separately. Oxlint refuses any other import of it.
