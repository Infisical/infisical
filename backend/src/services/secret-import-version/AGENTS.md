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
- **Pins are written only inside the create and repoint transactions** (`pinSourceVersions`, which reads
  `secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId` with the transaction). Nothing updates them when the
  source changes yet, and no read path uses them yet: every import read still filters `isReplication = false`, so a
  pinned import contributes no secrets.
- **Pins cover the source folder's own shared secrets**: no personal overrides, and nothing the source folder imports.
- **`ignoreChangePolicy`** is `false` on a pinned import and `true` on a direct import (`secretImportService.createImport`).
- **`secret_import_versions.secretVersionId` is `ON DELETE RESTRICT`.** Code that hard-deletes `secret_versions_v2` rows
  must leave pinned versions alone or delete their pins first; `pruneOrphanedVersions` and the project and environment
  hard-delete jobs don't yet.
