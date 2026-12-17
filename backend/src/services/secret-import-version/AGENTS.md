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
- **Pins are written in four places.** The create and repoint transactions (`pinSourceVersions`) and the
  `QueueName.SecretImportPinReconcile` worker (`secret-import-version-queue.ts`, `reconcileImportPins`) hold
  `folderDAL.lockFoldersForUpdate` on the destination folder. The fourth is the secret write itself (next bullet). A
  new writer that inserts or removes an import's whole set of pins must take the `FOR UPDATE` lock, or a repoint and a
  reconcile can interleave and leave pins from the old source.
- **A secret write moves the pins in its own transaction**, from `secretV2BridgeService` (`createSecret`,
  `updateSecret`, `deleteSecret` and the three bulk variants) through `pinCreatedSecrets`, `movePinsOfUpdatedSecrets`
  and `removePinsOfDeletedSecrets`, shared secrets only. A create pins the new secret in the imports that read the
  folder directly and holds `folderDAL.lockFoldersForShare` on their folders: that excludes a repoint, an import delete
  and a reconcile without blocking secret writes into those folders, which a `FOR UPDATE` lock would. An update or a
  delete changes every pin of the secret id, chained imports included, and takes no folder lock, because neither
  inserts a pin and `moveNewerPinsBySecretIds` only moves one forward. These writes ignore secret change policies for
  now. A bulk call that was handed a transaction (`providedTx`) moves pins only when the caller also passes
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
- **A destination under a secret change policy is skipped** unless its import has `ignoreChangePolicy`: its pins stay,
  nothing downstream is synced, and `replicationStatus` says why once the import is behind its source. Opening a change
  request for the pin changes is not built yet.
- **`ignoreChangePolicy`** is `false` on a pinned import and `true` on a direct import (`secretImportService.createImport`).
- **`secret_import_versions.secretVersionId` is `ON DELETE RESTRICT`.** Code that hard-deletes `secret_versions_v2` rows
  must leave pinned versions alone or delete their pins first; `pruneOrphanedVersions` and the project and environment
  hard-delete jobs don't yet.
