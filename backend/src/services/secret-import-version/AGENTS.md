# Pinned secret imports

A replicated import (`secret_imports.isReplication = true`) created from now on is a pinned import
(`secret_imports.isPinned = true`): one `secret_imports` row plus one `secret_import_versions` row per shared secret of
the source folder, each pointing at a `secret_versions_v2` id. It has no reserved import row and no reserved replication
folder.

- **`secretImportService` routes, this service writes.** Routers and MCP tools keep calling `secretImportService`; its
  `createImport`, `updateImport` and `deleteImport` hand pinned imports to `secretImportVersionService`. Don't call this
  service from a router, or the cross-project and direct import paths are skipped.
- **Pinned or legacy is decided by `isPinned`.** Both kinds have `isReplication = true`; a replicated import with
  `isPinned = false` still copies into a reserved folder. Check `isPinned`, never `isReplication` alone, wherever the
  two must be treated differently.
- **A legacy replicated import can have a pinned twin, which reads skip** (temporary, until the legacy imports are
  deleted). The migration `add-pinned-twins-for-replicated-imports` gives each legacy import a second, pinned row for
  the same source in the same folder, holding as pins what its reserved folder serves. A pinned import is shadowed
  while its folder has a row with the same `importEnv` and `importPath`, `isReplication = true` and
  `isPinned = false`: the replicated copies keep serving, and `whereNotShadowedByReplicatedImport`
  (`secret-import-dal.ts`) keeps the twin out of `findPinnedByFolderIds` (API reads, secret syncs, the chain walk), the
  import lists (`find` with `omitShadowedPinned`), the imports-per-folder limit, the folder move guard and the policy
  import list. A new read or count of pinned imports must apply it too. Pin writers do not: the twin is an ordinary
  pinned import for the reconcile worker and the secret write hooks, so its pins stay current, and it chains into the
  imports that pin its folder. Deleting or repointing the legacy import deletes or repoints its twin in the same
  transaction (`deleteTwinOfReplicatedImport`, `repointTwinOfReplicatedImport`), or the twin would start serving on
  its own.
- **The replication worker skips pinned imports** (`secret-replication-service.ts` drops `isPinned` destinations).
  Without that, the first write at the source builds a reserved folder and copies secrets for a pinned import.
  `resyncSecretImportReplication` hands them to `resyncImport` instead, which queues the reconcile worker for the
  source with `pickOnlyImportIds`: the worker reconciles only those imports, syncs their destinations even when no pin
  changed, and owns their `SecretImportReplicationRunning` marker, as the replication worker does for legacy ones.
- **The destination folder row is the lock for the pins of every import in that folder.** Every pin writer takes it:

  | Writer | Lock on the destination folder (`folderDAL`) |
  |---|---|
  | Import create, repoint, reorder and delete, pinned or direct | `lockFoldersForUpdate`, first statement |
  | Reconcile worker (`reconcileImportPins`, `holdImportPinsForApproval`), merge of a request (`applyImportPinLines`) and a user closing one (`updateApprovalStatus`) | `lockFoldersForNoKeyUpdate`, first statement |
  | Folder change (`reconcilePinsOfSourcePaths`) | `tryLockFoldersForNoKeyUpdate` |
  | Secret write (`pinCreatedSecrets`, `movePinsOfUpdatedSecrets`, `removePinsOfDeletedSecrets`) | `tryLockFoldersForShare` |

  - A writer that waits for the lock takes it as the first statement of its transaction, on one folder, then the
    policy, then request rows, so it never waits for the lock while holding another one. Merging or closing an
    import request therefore locks the folder before the request row, unlike ordinary change requests: the worker
    holds the folder while it closes the request it replaces. Read the policy only after the lock, with `tx`: a
    folder rename holds this lock on its whole subtree, so a writer that asked `findImportsHeldByChangePolicy`
    before waiting behind one that moves the destination under a policy writes pins nobody approved.
  - A secret write or a folder change already holds locks when it reaches the pins, so it takes a try-lock
    (`SKIP LOCKED`) and writes only the imports whose folder came back. A **busy** import is left to the worker,
    like a held one. It reads the policy after the try-lock, for the same reason as a waiting writer, so it locks the
    held imports' folders too. Give a new inline writer a try-lock: a blocking lock taken after the write's own insert crosses
    a rename of a common ancestor, which locks the subtree in id order.
  - **The source environment row is locked after the destination folder**, never before. Create and repoint take
    `findByIdForKeyShare` on it and answer not found when it is pending deletion; a soft delete takes
    `lockByProjectId` once it holds its folders. A folder lock taken while holding the environment must be a
    try-lock, or it deadlocks with a create that holds the folder and waits for the environment.
  - **Deleting or restoring an environment invalidates the secret cache after commit**
    (`$invalidateSecretCacheAfterCommit`), never with its `tx`. A secret create or update locks the environment row
    before the cache version row, and a secret delete locks them the other way around, so an environment transaction
    that takes both can deadlock with one of them in any order.
  - Whoever rewrites an import's whole set of pins takes the exclusive lock, or a repoint and a reconcile interleave
    and leave pins from the old source. `FOR NO KEY UPDATE` is enough for that and lets secrets be inserted into the
    destination folder meanwhile.
  - A position change is a key update on `secret_imports` (the unique `folderId`, `position` constraint), which
    blocks the foreign key check of a pin insert. Every reorder and delete of an import, direct ones included, holds
    `lockFoldersForUpdate` on its folder so it never meets one.
- **A secret write moves the pins in its own transaction**, from `secretV2BridgeService` (`createSecret`,
  `updateSecret`, `deleteSecret` and the three bulk variants) through `pinCreatedSecrets`, `movePinsOfUpdatedSecrets`
  and `removePinsOfDeletedSecrets`, shared secrets only. A create pins the new secret in the imports that read the
  folder directly. An update or a delete changes the pins of the secret id in every import it locked, chained imports
  included. A bulk call that was handed a transaction (`providedTx`) moves pins only when the caller also passes
  `deferredPinnedImportSyncs`, which collects the changed import ids for the caller to pass to
  `syncPinnedImportDestinations` after its own commit; `pitService.processNewCommitRaw` does. Without it the call skips
  the pins, since nothing would sync the destinations.
- **After commit the write syncs each destination it changed** (`syncPinnedImportDestinations`), because the
  reconcile worker finds those pins already right and syncs nothing for them. When that sync cannot be queued, the
  import is marked `isReplicationSuccess = false` with `PIN_DESTINATION_SYNC_FAILED_STATUS`, only over an empty
  `replicationStatus`, and the worker syncs the destination of a marked import even when no pin changed, on the next
  change to the source or a resync. An environment restore marks the same way; a soft delete only logs, because the
  worker skips an environment pending deletion. The worker still runs from the write's
  own `syncSecrets`: it finishes the imports the write left alone (the pins of a busy one, the change request of a held
  one), and it is the only thing that moves pins for writers that are not hooked (change request merge, moves, reference
  rewrites, point-in-time rollback, and a new secret reaching a chained import). Rotation and honey token writes pass
  `excludeReplication: true`, which skips the worker, so their pins move only with the next write that runs it, as
  legacy replicated imports do.
- **API reads serve pins through `fnSecretsV2FromImports`**, which calls `getSecretsFromPinnedImports` when it is given
  `secretImportVersionService` and the `folderIds` being read. It also serves the pins of every same-project folder
  the read reaches through direct imports, at any depth. The import queries keep filtering
  `isReplication = false`, so a caller that does not pass the service gets no pinned secrets: `secretV2BridgeService`
  (`getSecrets`, `getSecretByName`), `secretImportService.getRawSecretsFromImports` and secret syncs
  (`buildSyncPayload`) pass it, integrations and Relative-mode reference expansion
  (`createFetchFolderSecretsWithImports`) don't yet. Code built before this service (the secret sync queue, which
  `secretQueueService` depends on) passes the reader from `pinnedImportReaderFactory` instead: the same read
  functions, built from DALs alone. Only code that runs for `shouldUseSecretV2Bridge` projects may pass either, since
  pins point at `secret_versions_v2`.
- **A pinned secret is read from its version row**, never from `secrets_v2`, and is reported with the source secret's
  id. A pin with `deletedAt` set is not served (see the environment bullet below).
- **Tags play no part in a pinned secret's access.** Reads check the import's source environment, path and key with no
  tags, change request lines check the versions' folders the same way, and the secret is returned with no tags, like
  the copies of a legacy replicated import. So a rule on a tag neither hides nor grants a pinned secret. Direct imports
  still check the source secret's tags, including the ones resolved live in a pinned import's chain.
- **A caller that checks the value separately from the listing passes `hasPinnedSecretValueAccess`** to
  `fnSecretsV2FromImports` and reads `secretValueHidden` (`getSecretByName`). A pinned import reached through a direct
  import lands in that direct import's list, so a value check on the list's own source never looks at the pinned
  source.
- **A pinned secret is served with the pinned version's metadata, never the live secret's unless they are the same
  version** (`pickPinnedVersionMetadata`). A held import pins an older version, and the live rows would give its
  destination metadata nobody approved, or a renamed secret's metadata under the key the reader was allowed to see.
  `secret_versions_v2.metadata` holds an array only when the write passed `secretMetadata` (`[]` clears it) and `null`
  when the write left metadata alone, so an older pin takes the newest version at or below it that stored an array.
  A pin at the secret's current version reads `resource_metadata` instead, because the version that last stored
  metadata may have been pruned.
- **Imports that are not pinned in a pinned import's chain are resolved live at read time** (temporary, until direct
  imports are converted to pinned imports). Pins skip a direct import, or a legacy reserved row, sitting in the source
  folder or further down the chain of pinned imports, so `fnSecretsV2FromImports` finds them with
  `findUnpinnedImportsInPinnedChains` and adds their secrets after the pinned ones. A key already served is skipped, and
  the imports come nearest folder first, then last position first, so the last import wins a shared key as it does in
  legacy replication. Those values are not pinned and change with their source, so a pinned import whose folder is
  under a change policy never gets them (`findImportsHeldByChangePolicy` with `ActorType.USER`, whom every policy
  holds): it serves its pins alone, or a write at the far source would change it with no request. The walk in
  `findUnpinnedImportsInPinnedChains` stops at such an import as well, so a folder that pins its folder serves no more
  than that folder does.
  `getImportsMultiEnv` reports a pinned import that does get them with `hasNestedImports: true` and no count. Remove
  all three together; each carries the same TODO.
- **Pins hold what the source folder serves, one secret per key** (`resolveSourcePins`): its own shared secrets at
  their latest version, plus whatever the imports sitting in the source folder pin. No personal overrides. A direct
  import in the source folder has no pins, so nothing chains through it. When two of those share a key,
  `pickSourcePinsByKey` pins one: the source folder's own secret, otherwise the one pinned by the last pinned import
  in the source folder. The other is not pinned, so a different winner is a different set of pins, and a held import
  gets it as a `delete` line and an `add` line to approve.
- **A read never picks a key's winner from the positions of the source's imports**, or reordering them would change
  what a destination under a change policy serves with no request. `resolvePinnedKeyWinners` decides from the import's
  own pins (the source folder's own secret, otherwise the newest version), and only matters for the two pins an inline
  secret write can leave under one key until the reconcile worker removes the loser. Any other read of pins must go
  through it, or it returns both.
- **Reordering a pinned import syncs its folder** (`updateImport`), because the order decides which secret the imports
  reading that folder pin and nothing else tells the reconcile worker. A direct import's reorder never changes the
  order of the pinned ones, so it syncs nothing.
- **The reconcile worker runs from the `QueueName.SecretSync` worker for the folder that changed** and handles one hop:
  it reconciles the pinned imports reading that folder, then calls `syncSecrets` on each destination whose pins
  changed, which runs it again for the next folder in the chain. It carries `_depth` and the dedupe maps like
  replication does, so keep passing them or a cycle of imports never stops.
- **A pin only moves to a newer version.** `secretImportVersionDAL.upsertNewerPins` compares
  `secret_versions_v2.version` on the conflict, so jobs running out of order cannot move a pin back. Write pins of an
  existing import through it, never with a plain update. Removing a pin has no version to compare, which is why
  `reconcileImportPins` removes pins under the folder lock from the same read it upserts from.
- **A job that reruns syncs every destination it reconciles**, changed or not (`job.attemptsStarted > 1`). A run that
  died after committing pins finds nothing left to change, and without this the rest of the chain would never hear
  about it. An import with `isReplicationSuccess = false` is synced the same way, which is the retry of a destination
  sync that could not be queued.
- **A destination under a secret change policy gets a change request instead of new pins**, unless its import has
  `ignoreChangePolicy` or `shouldApplyPolicy` lets the writer through (the platform, or an identity the policy
  bypasses). Only the reconcile worker opens that request (`holdImportPinsForApproval`). Every inline writer asks
  `findImportsHeldByChangePolicy` and leaves a held import alone: the three secret write hooks and
  `reconcilePinsOfSourcePaths` (folder rename, delete and move). A new writer must do the same, or it moves
  pins nobody approved. Don't open requests inline: the worker reruns after every write, so one opener keeps the
  diff, the locking and the notifications out of the secret write transaction. Import create and repoint pin at once
  only when the import is not held, and `pinSourceVersions` then records `lastReplicated` and
  `isReplicationSuccess` in that same transaction: the reconcile worker writes those fields only when pins change,
  so an import that already matches its source would otherwise stay pending. A held one gets no pins and
  `PINS_AWAITING_APPROVAL_STATUS`, and after commit they queue `reconcileSecretImportPins` for the **source** path
  (`$queueReconcileOfSource`) so the worker opens the request with an `add` line per source secret. The destination
  `syncSecrets` they also run never reaches it, because the worker only reconciles the imports reading the path
  that changed.
- **The set-based statements name the imports they write.** An update or a delete matches pins by secret id, so
  `$findWritableImportIdsPinningSecrets` passes `secretImportIds`: the imports pinning those secrets, without the held
  and busy ones, and without the imports whose source is the folder of a blocked one. The pins of the rest stay, nothing
  is synced for them, and the chain stops at a held import until its request is merged. Pass the list of imports to
  write, never a list to exclude, or an import that starts pinning the secret meanwhile is written without its lock.
- **`moveNewerPinsBySecretIds` is raw SQL on purpose.** Knex's `update().updateFrom(subquery)` emits the bindings of
  the outer `where` before the subquery's, while the placeholders come in the other order, so adding a value to that
  `where` (the import ids) shifts every binding. Keep the statement raw, or keep values out of its `where`.
- **One open request per import, carrying the whole difference.** Under the destination folder lock,
  `holdImportPinsForApproval` computes `computeImportPinDiff`
  (add, update and delete lines against the current pins) and calls
  `secretChangeRequestService.syncImportPinChangeRequest`, which leaves an open request with the same lines alone,
  closes it when the difference is empty, and otherwise closes it and opens a new one. The worker runs after every
  write, so without the "same lines" check each run would replace the request. The lines live in
  `secret_change_request_import_versions` and the request's `secretImportId`; `replicationStatus` holds
  `PINS_AWAITING_APPROVAL_STATUS` while one is open. The merge clears it in its own transaction, under the folder lock,
  so it never hides a request the worker opened since; a user closing the last open request sets
  `PINS_CHANGE_REQUEST_CLOSED_STATUS`, and only over `PINS_AWAITING_APPROVAL_STATUS`, so a refusal or failure reason
  stays. Every request the worker or an import delete closes (`closeOpenRequests`) sends the Closed webhook after
  commit, like a user's close.
- **A merge applies an `add` or `update` line only while its source secret is live** (`findLiveSecretIds` in
  `applyImportPinLines`): the secret still exists and its environment isn't pending deletion. The worker closes a
  request whose source is gone, but only seconds later and one hop at a time, and until then a merge would pin a
  deleted secret. Such a line is reported as a conflict. `delete` lines skip this check.
- **An import request is never reopened** (`updateApprovalStatus` refuses with `ReopenImportChangeRequest`, and
  both frontends hide the button). Its lines were diffed against the source when it opened, so a reopened one could
  pin versions the source has since deleted; the next source change opens a fresh request instead. A line's `op` is an `ImportPinLineOp` (`add`, `update`,
  `delete`), not a `SecretOperations`: the API maps `add` to `create` through `toCommitOperation` when it lists the
  lines as commits.
- **The worker also runs for a source path whose folder is gone.** A renamed or deleted source folder leaves imports
  with pins to remove. `reconcilePinsOfSourcePaths` removes them inline for the imports it locked, and for the held and
  busy ones it queues `reconcileSecretImportPins` for the old path after its transaction commits. For a path with no
  folder the worker opens the request of a held import (every pin becomes a `delete` line) and removes the pins of any
  other import under the folder lock, once it has checked there that the import still reads the path and the path
  still has no folder.
- **The worker checks under the lock that the import still reads the job's path before it looks at the policy.**
  `holdImportPinsForApproval` reads the import's current source, so after a repoint it would open the new source's
  request as the job's actor, who can open that request and read its secret names and comments.
- **Deleting or repointing an import closes its open requests** (`closeImportPinChangeRequests`) in the same
  transaction, before the row goes. `secret_change_requests.secretImportId` has no foreign key, so merged and closed
  requests stay listed after their import is deleted; code that reads one must handle the import being gone.
- **A request line's value is authorized against the folder its version lives in and that version's key**
  (`formatImportPinCommits`, `secret_versions_v2.folderId`), never against the import's source: a repoint keeps the
  lines of the requests it closes, so the import's current source would let a reader of the new source read the old
  one's values. A line with two versions is masked unless both pass, so a rule on a secret name hides a renamed secret
  under either name. That column has no foreign key either, and a version whose folder is gone is shown only to a
  reviewer of an open request.
- **Deleting or restoring an environment changes only the imports that read it directly** (`importEnv`, found by
  `secretImportDAL.findPinnedReadingEnvironment`); the rest of a chain follows through the reconcile worker, as it does
  when a source secret is deleted or created. All three run in the environment's own transaction, before any
  environment row is written, so the destination folder lock is taken first.
  - **Soft delete** (`softDeletePinsOfEnvironment`) sets `secret_import_versions.deletedAt` on every pin of those
    imports. It reads the imports again once it holds their folder locks and the environment lock: a repoint that held
    a lock has moved its import to another source, whose pins must stay served, and a create may have added one. A new
    import whose folder is busy fails the delete with a conflict, for the user to retry. An import under a change policy keeps its pins and gets a request with a `delete` line per pin instead
    (`holdImportPinsForApproval` with `isSourceDeleted`, the one request opened outside the worker, because the worker
    returns early for an environment it cannot resolve). After commit it syncs the destinations that stopped serving.
  - **Restore** (`restorePinsOfEnvironment`) clears `deletedAt`, syncs those destinations and queues
    `reconcileSecretImportPins` for every source path read in the environment. The worker closes a delete request
    that is still open and opens an `add` request where it was already merged.
  - **Hard delete** (`releasePinsOfDeletedEnvironment`, from `deleteEnvironment` with `hardDelete` and the
    `processEnvHardDelete` worker) closes the open requests of the imports the cascade removes (no foreign key), then
    syncs the folders that imported the environment. Any new path that deletes an environment must call it before the
    row goes. It syncs nothing for `ActorType.PLATFORM`, which bypasses every policy and would remove pins a pending
    request covers, so the expiry worker passes whoever soft-deleted the environment.
  - **`deletedAt` is what readers check**: `findPinnedVersionsByImportIds`, `countPinnedKeysNotInDestination`,
    `findPinsByImportFolderId` (so the next hop sees the pin as gone) and `resolvePinnedKeyWinners`. A new read of pins
    must filter it too. Writers don't: a pin is only marked while its import's source environment is pending deletion,
    and nothing reconciles that import until restore clears the mark.
  - `findPinnedByFolderIds` returns a pinned import of an environment pending deletion only while it still has a pin
    without `deletedAt`, which is how a destination under a policy keeps serving until its delete request merges.
  - The expiry worker's version batches skip versions pinned by an import outside the environment
    (`versionIdsPinnedOutsideEnvSubquery`), or a pending delete request would lose its lines and its destination the
    secrets. `pruneOrphanedVersions` removes them once nothing pins them.
- **`folderCommitService` cannot tell which imports are held**, because the services that know
  (`secretChangePolicyService`, and this one) are built after it. Its rollback and revert entry points take a
  `reconcilePinnedImports` callback instead, which `pitService` builds from `reconcilePinsOfSourcePaths`. That is the
  only function that reconciles the imports reading a changed path; don't rebuild it from `reconcileImportPins` there,
  or the pins of held imports get written.
- **`ignoreChangePolicy`** is `false` on a pinned import and `true` on a direct import (`secretImportService.createImport`).
- **`secret_import_versions.secretVersionId` is `ON DELETE RESTRICT`**, and the change request line columns
  `fromSecretVersionId` / `toSecretVersionId` refuse the delete too (lines stay after the request closes). Code that
  hard-deletes `secret_versions_v2` rows must leave those versions alone or delete the pins and lines first:
  `pruneOrphanedVersions` skips them, and the project and environment hard-delete jobs delete them in each batch
  (`hardDeleteSecretVersionsInBatches`).
