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
- **The replication worker skips pinned imports** (`secret-replication-service.ts` drops `isPinned` destinations).
  Without that, the first write at the source builds a reserved folder and copies secrets for a pinned import.
  `resyncSecretImportReplication` refuses them for the same reason.
- **Pins are written in five places.** The create and repoint transactions (`pinSourceVersions`), the
  `QueueName.SecretImportPinReconcile` worker (`secret-import-version-queue.ts`, `reconcileImportPins`) and the merge
  of a change request (`applyImportPinLines`, called by `mergeSecretApprovalRequest`) hold
  `folderDAL.lockFoldersForUpdate` on the destination folder. The fifth is the secret write itself (next bullet). A
  new writer that inserts or removes an import's whole set of pins must take the `FOR UPDATE` lock, or a repoint and a
  reconcile can interleave and leave pins from the old source.
- **A secret write moves the pins in its own transaction**, from `secretV2BridgeService` (`createSecret`,
  `updateSecret`, `deleteSecret` and the three bulk variants) through `pinCreatedSecrets`, `movePinsOfUpdatedSecrets`
  and `removePinsOfDeletedSecrets`, shared secrets only. A create pins the new secret in the imports that read the
  folder directly and holds `folderDAL.lockFoldersForShare` on their folders: that excludes a repoint, an import delete
  and a reconcile without blocking secret writes into those folders, which a `FOR UPDATE` lock would. An update or a
  delete changes every pin of the secret id, chained imports included, and takes no folder lock, because neither
  inserts a pin and `moveNewerPinsBySecretIds` only moves one forward. A bulk call that was handed a transaction (`providedTx`) moves pins only when the caller also passes
  `deferredPinnedImportSyncs`, which collects the changed import ids for the caller to pass to
  `syncPinnedImportDestinations` after its own commit; `pitService.processNewCommitRaw` does. Without it the call skips
  the pins, since nothing would sync the destinations.
- **After commit the write syncs each destination it changed** (`syncPinnedImportDestinations`), because the
  reconcile worker finds those pins already right and syncs nothing for them. The worker still runs from the write's
  own `syncSecrets`: it removes a pin a racing reconcile re-inserted for a deleted secret, and it is the only thing
  that moves pins for writers that are not hooked (change request merge, rotation, honey tokens, moves, reference
  rewrites, point-in-time rollback, and a new secret reaching a chained import).
- **API reads serve pins through `fnSecretsV2FromImports`**, which calls `getSecretsFromPinnedImports` when it is given
  `secretImportVersionService` and the `folderIds` being read. The import queries keep filtering
  `isReplication = false`, so a caller that does not pass the service gets no pinned secrets: `secretV2BridgeService`
  (`getSecrets`, `getSecretByName`) and `secretImportService.getRawSecretsFromImports` pass it, integrations, secret
  syncs and Relative-mode reference expansion (`createFetchFolderSecretsWithImports`) don't yet. Only code that runs
  for `shouldUseSecretV2Bridge` projects may pass it, since pins point at `secret_versions_v2`.
- **A pinned secret is read from its version row**, never from `secrets_v2`, and is reported with the source secret's
  id and the tags of that version (`secret_version_v2_tag`). The read checks access against the import's source
  environment and path with those tags, as a direct import does, so don't drop them.
- **Imports that are not pinned in a pinned import's chain are resolved live at read time** (temporary, until direct
  imports are converted to pinned imports). Pins skip a direct import, or a legacy reserved row, sitting in the source
  folder or further down the chain of pinned imports, so `fnSecretsV2FromImports` finds them with
  `findUnpinnedImportsInPinnedChains` and adds their secrets after the pinned ones. Those values are not pinned: they
  change with their source, even under a change policy. `getImportsMultiEnv` reports such a pinned import with
  `hasNestedImports: true` and no count. Remove all three together; each carries the same TODO.
- **One pinned import can hold two pins with the same key** (two secret ids). `resolvePinnedKeyWinners` returns one:
  the source folder's own secret, otherwise the one pinned by the last pinned import in the source folder, repeated
  down the chain. Any other read of pins must go through it, or it returns both.
- **Pins cover every secret the source folder resolves** (`resolveSourcePins`): its own shared secrets at their latest
  version, plus whatever the imports sitting in the source folder pin. No personal overrides. A direct import in the
  source folder has no pins, so nothing chains through it.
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
  about it.
- **A destination under a secret change policy gets a change request instead of new pins**, unless its import has
  `ignoreChangePolicy` or `shouldApplyPolicy` lets the writer through (the platform, or an identity the policy
  bypasses). Only the reconcile worker opens that request (`holdImportPinsForApproval`). Every inline writer asks
  `$resolveHeldImports` and leaves a held import alone: the three secret write hooks and
  `reconcilePinsOfSourcePaths` (folder create, rename, delete and move). A new writer must do the same, or it moves
  pins nobody approved. Don't open requests inline: the worker reruns after every write, so one opener keeps the
  diff, the locking and the notifications out of the secret write transaction. Import create and repoint are the
  exception and pin at once.
- **A held import is excluded from the set-based statements, and so is everything downstream of it.** An update or a
  delete matches pins by secret id across every import, so `$findImportIdsBlockedByChangePolicy` passes the held
  imports, plus the imports whose source is the folder of a blocked one, as `excludeImportIds`. Their pins stay,
  nothing is synced for them, and the chain stops at the held import until its request is merged.
- **`moveNewerPinsBySecretIds` is raw SQL on purpose.** Knex's `update().updateFrom(subquery)` emits the bindings of
  the outer `where` before the subquery's, while the placeholders come in the other order, so adding a value to that
  `where` (the excluded import ids) shifts every binding. Keep the statement raw, or keep values out of its `where`.
- **One open request per import, carrying the whole difference.** `holdImportPinsForApproval` takes
  `lockFoldersForUpdate` on the destination, like every other whole-set writer, computes `computeImportPinDiff`
  (add, update and delete lines against the current pins) and calls
  `secretChangeRequestService.syncImportPinChangeRequest`, which leaves an open request with the same lines alone,
  closes it when the difference is empty, and otherwise closes it and opens a new one. The worker runs after every
  write, so without the "same lines" check each run would replace the request. The lines live in
  `secret_change_request_import_versions` and the request's `secretImportId`; `replicationStatus` holds
  `PINS_AWAITING_APPROVAL_STATUS` while one is open. A line's `op` is an `ImportPinLineOp` (`add`, `update`,
  `delete`), not a `SecretOperations`: the API maps `add` to `create` through `toCommitOperation` when it lists the
  lines as commits.
- **Lock order for these requests: destination folder, policy, request rows.** Merging or reopening one of these
  requests takes the folder `FOR UPDATE` before the request row, unlike ordinary change requests, because the worker
  holds the folder while it closes the request it replaces.
- **The worker also runs for a source path whose folder is gone.** A renamed or deleted source folder leaves a held
  import with pins to remove, and the worker is the only opener, so `reconcilePinsOfSourcePaths` queues
  `reconcileSecretImportPins` for the old path after its transaction commits, and the worker handles the held imports
  reading a path with no folder (every pin becomes a `delete` line). It skips the other imports there: the folder
  change already reconciled them inline.
- **Deleting or repointing an import closes its open requests** (`closeImportPinChangeRequests`) in the same
  transaction, before the row goes: `secret_change_requests.secretImportId` cascades, which would leave the
  `approval_requests` row open with nothing under it.
- **`folderCommitService` cannot tell which imports are held**, because the services that know
  (`secretChangePolicyService`, and this one) are built after it. Its rollback and revert entry points take a
  `reconcilePinnedImports` callback instead, which `pitService` builds from `reconcilePinsOfSourcePaths`. That is the
  only function that reconciles the imports reading a changed path; don't rebuild it from `reconcileImportPins` there,
  or the pins of held imports get written.
- **`ignoreChangePolicy`** is `false` on a pinned import and `true` on a direct import (`secretImportService.createImport`).
- **`secret_import_versions.secretVersionId` is `ON DELETE RESTRICT`.** Code that hard-deletes `secret_versions_v2` rows
  must leave pinned versions alone or delete their pins first; `pruneOrphanedVersions` and the project and environment
  hard-delete jobs don't yet.
