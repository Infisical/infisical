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
- The auto-approval linked-record lock key lives only in `data-access/approvals-locks.ts`
  (`linkedRecordLockKey`). Pods of the previous release take the same advisory locks, so never change its format or
  the lock SQL.

## Legacy ports

Auto-approval evaluation (`TAutoApprovalEngine`) and approval notifications (`TApprovalNotifier`) still live in
`services/approval-policy/`, reached through `registerLegacyPorts` (`services/approval-policy/approvals-legacy-ports.ts`),
a declared exception to "a domain never takes legacy services". `start()` refuses to run without them. Their outputs
(auto-approval outcome, catalog, input details, audit events) cross the module as `unknown`;
`services/approval-policy/approvals-legacy-shapes.ts` names them again for the routes that return them. Don't widen
the ports: new behavior goes into the domain.

## Still outside the module

The legacy approval DALs in `services/approval-policy/` remain for code not yet moved: secret change requests,
secret access's own step engine, delegated approval and membership reaping (`privilege-store.ts` revokes grants
directly). Oxlint refuses new imports of them.
