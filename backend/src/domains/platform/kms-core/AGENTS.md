# KMS Core domain

The root key, internal KMS keys, org and project keys (the KMS key and data key each gets on first use, and the
project certificate key), root key rotation, and, through the enterprise edition, HSM root key wrapping and external
KMS keys (AWS, GCP). Depends on no other domain. Every product that encrypts calls it; CMEK and KMIP are the KMS
product built on it.

| Layer             | Holds                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ce/models/`      | `KmsKey` (`kms_keys` + `internal_kms` + `external_kms`), `KeyMaterial`, `RootKey`, `LiveRootKeys`, `RootKeyConfig`, `RootKeyRing`, `KekHistoryEntry`, `OrganizationKey`, `ProjectKey`, `DataKey`, `EncryptedDataKey`, and the frozen formats (`KmsCiphertext`, `WrappedKeyPayload`, `ProjectKeyBackup`, `InstanceEncryptionKey`)                                                     |
| `ce/data-access/` | One store per entity, `kms-core-locks.ts` (the frozen lock ids), `kms-core-stores.ts` (`buildKmsCoreStoreAccess`), `project-data-key-cache.ts` (Redis), `root-key-value-table.ts` (re-encryptors for its own tables), `root-key-reencryption-store.ts` (Redis)                                                                                                                       |
| `ce/services/`    | `root-key/` (`KmsRootKeyService`, `RootKeyLoader`, `RootKeyWrappings`: the software or HSM wrapping per strategy), `root-key-reencryption/` (`RootKeyReencryptionService`), `kms-key/` (`KmsKeyService`), `data-key/` (`KmsDataKeyService`), `helpers/key-cipher.ts` (`KeyCipher`: internal or external key dispatch, one per store binding), `helpers/root-key-reencryption-queue.ts` (`RootKeyReencryptionQueue`), `dependencies.ts` (store, cache and enterprise port types)                                      |
| `ee/`             | `models/` (`AwsProviderInputs`, `ExternalKmsProviderInputsVersion`), `clients/hsm/` (PKCS#11 client, `HsmRootKeyWrapper`), `clients/external-kms/` (AWS, GCP), `services/external-key-cipher/` (`ExternalKeyCipherService`), `KmsCoreEeModule` handing both to CE as `TKmsCoreHooks`; `services/external-kms/` (`ExternalKmsService`, key management) built by `ExternalKmsEeModule` |

`KmsCoreModule.create` loads the root keys (from the env key or the HSM, bootstrapping one on a new instance) before any
service exists and passes the same `LiveRootKeys` to each, so a service never runs without them. The module
exposes `kmsDataKeyService`, `kmsKeyService` and `kmsRootKeyService`, and consumers take the one they call under the
same name. The `kms` prefix keeps a deps list readable next to DALs and other services.

## Transactions

- **KMS Core joins a caller's transaction** through `kmsDataKeyService.within(tx)` and `kmsKeyService.within(tx)`;
  "KMS Core joins transactions" in `src/domains/AGENTS.md` lists what joins and the rules for callers. Legacy code
  passes `sealKnexTransaction(trx)`. A joined call sees the caller's uncommitted rows, so a project created in the
  same transaction gets its keys there.
- **A joined service is built on the transaction's stores and without the cache** (`within` in each service). Never
  read through `this.stores` (the replica) on a path `within` exposes, and never let a joined path touch the cache.
- **A joined call takes no savepoint**, so a database error aborts the caller's transaction, and anything that relied
  on rolling back its own work does it explicitly instead: a lost certificate key claim deletes the key it inserted.
  Any error from a joined call means the caller rolls back.
- **Closures must not outlive the transaction.** `kmsKeyService.within(tx).decryptWithKmsKey` loads archived key
  versions up front (the `KeyCipher` from `keyCipher.joined(stores)`), because a decryptor called after the commit cannot
  use the transaction.
- **First use writes only an empty column, under the frozen locks.** Org and project keys take the advisory lock,
  re-read and claim (`claimKmsKey`, `claimDataKey`); joined, the lock is held until the caller commits. The certificate
  key is a compare-and-swap (`claimCertificateKey`).
- **External keys call the provider wherever the call runs**, inside a caller's transaction too. Key generation and
  import validation (`KeyMaterial.generate`/`import`) run before `run`.
- **Lock ids are frozen** (`KMS_LOCK_IDS` in `data-access/kms-core-locks.ts`): `pg_advisory_xact_lock(2025)` for the
  root key and `pgAdvisoryLockHashText("kms-org-key:<id>")` (and `kms-org-data-key`, `kms-project-key`,
  `kms-project-data-key`). Pods of the previous release take these exact ids during a deploy. The generic
  `TStoreLocks` hashes differently, so `buildKmsCoreStoreAccess` gives the runner `PostgresKmsCoreLocks` and ignores
  the generic locks. Take them in the order root key, org, project; key before data key.
- **Root key state reads the primary** (`{ readFrom: ReadFrom.Primary }`, or inside `run` where a lock is taken): a
  lagging replica could miss the key this pod holds, or show a superseded view to promote against. Boot bookkeeping
  re-reads a row under the root key lock before saving it.

## Project data-key cache

`ProjectDataKeyCache` keeps a project's encrypted data key in Redis so the hot path skips the project row.

- **Key, TTL and payload are frozen**: `kms-project-sm-material:<projectId>`, 300 s,
  `{"kmsSecretManagerKeyId","kmsSecretManagerEncryptedDataKey" (base64),"orgId"}` in that order. Pods of the previous
  release read and write the same entries during a deploy, and they write partial entries, which read as a miss.
- **It holds only what the project row holds**, never plaintext, and it is filled from the primary.
- **Never inside a transaction and never for a primary read**: an entry written from a transaction that rolls back
  would name a key that does not exist.
- **A key switch evicts after commit; a backup restore evicts before the write** (and is refused if Redis cannot
  evict, since a stale entry would keep serving the replaced data key) **and again after commit.**
- **A refill reads the project row again after writing** and drops the entry if a key switch committed meanwhile, so
  a slow miss cannot write back a key the switch just evicted.
- **An entry that does not open** (a key deleted since, an eviction that failed) is read again from the primary once
  and replaced.

## Root key rows

- **`internalRootKeyVersion` says which root key a `kms_root_config` row holds.** Rows with the same version are KEK
  copies of one root key, so never number root keys by `createdAt` or row order.
  `internalRootKeyStatus` (`InternalRootKeyStatus`) and `internalRootKeyActivatedAt` belong to the root key, so every
  copy of one key carries the same values. `activatedAt` is when that row's KEK wrapping took effect, and every KEK
  promotion sets it, so never show it as the root key's activation date.
- **A row's KEK state comes from its timestamps, read only through `RootKeyConfig.kekState`** (`KekState`):
  `supersededAt` set is retained, no `activatedAt` is staged, anything else is active. The fixed-id row is never
  staged, because migrations that run before `20260819120000_kek-rotation` read it without `activatedAt`. There is
  no state column: pods of the previous release write the same timestamps, including when they promote by rewriting
  the fixed-id row, so a stored state could fall out of step with them. Never tell copies apart by id.
- **A KEK rotation is one copy per root key a pod loads.** `createRotation` stages a copy of each and refuses when the
  pod has not loaded one; `RootKeyRing.promote` flips the roles of every copy and never rewrites a row; a strategy
  switch rewraps the active copy of every root key that is not retired, in one transaction. Discard or remove a KEK's
  copies together (`stagedCopies`, `retainedWith`), and let `removeRootKeyConfig` retire its history entry, which it
  does only with the last copy.
- **The fixed-id row (`KMS_ROOT_CONFIG_UUID`) is only root key 1's original row.** After a KEK promotion it is a
  retained copy, and the cleanup deletes it after `KMS_ROOT_KEY_RETENTION_DAYS` like any other, so never look a key
  up by that id: use `RootKeyRing.active`. Once it is gone the previous release has no root key admin page and cannot
  boot while a KEK rotation is staged. The cleanup only ever removes retained KEK copies: a retired root key keeps
  its active copy.
- **A row read or inserted before the columns exist is root key 1, `active`**: `RootKeyConfig.restore` defaults them
  and `RootKeyConfigStore.insert` leaves the defaults to the database, because migrations bootstrap the root key
  before the columns are added.
- **Encrypt and decrypt with the root key only through `LiveRootKeys`**, never a bare `RootKey`: it writes
  the active version's trailer and reads every live version. `RootKey` is for generating, wrapping and unwrapping a
  key. Don't confuse it with `RootKeyRing`, the KEK-wrapped rows in the table: `LiveRootKeys` is the unwrapped
  keys a pod holds.
- **A pod loads the `active` and `retiring` root keys only** (`RootKeyRing.liveVersions`, one unwrap per version, an
  HSM round trip each): a `staged` key has encrypted nothing yet and a `retired` one decrypts nothing. It refuses to
  boot when the configured KEK opens the active one but not the retiring one, since values that key wrote may still
  be stored. Exactly one version is `active` (`RootKeyRing.writeVersion`); none or two fails boot.
- **A root key rotation stages one new root key** (`createRootKeyRotation`): generated and wrapped under the active
  key's strategy before the transaction, then inserted under the root key lock as `RootKeyRing.nextRootKeyVersion`
  with status `staged` and `activatedAt` set, since it is the active KEK copy of its key (`RootKeyConfig.stageRootKey`).
  `assertCanStageRootKey` refuses while a root key is `staged` or `retiring`, and while a KEK rotation is staged or
  its previous key is retained: the new key is wrapped only under the current KEK, so a pod booting on another one
  could not open it. For the same reason `assertCanStage` refuses a KEK rotation while a root key is `staged`.
- **A booting pod promotes a staged root key** (`RootKeyLoader.promoteStagedRootKey`), and only after it has opened
  that key and every live one: under the root key lock, `RootKeyRing.promoteRootKey` makes every copy of it `active`
  with `internalRootKeyActivatedAt` and every copy of the previous write key `retiring`, saved in one transaction. A
  pod that cannot open the staged key logs it and boots on the current keys. Migrations never promote.
- **A running pod loads a root key another pod promoted the first time it meets a value written with it**
  (`RootKeyReloader`), so the request waits instead of failing; concurrent misses share one load. Every service holds
  the pod's one `LiveRootKeys`, and `admit` adds the key for decrypting only: the write key and the cookie key change
  only at boot. Run anything in the domain that opens something wrapped with the root key through
  `RootKeyReloader.retrying` (`KeyCipher.withRootKeyReload` in services). It must only read, since it runs again after
  the load. Inside a caller's transaction, pass that transaction's stores (a joined `KeyCipher` does), so the load
  reads on it: a load that waits for another pool connection deadlocks once every connection is held by a
  transaction waiting on that load.
- **Every table that stores root key values has a registered `TRootKeyReencryptor`** (`RootKeyReencryptors`, sealed by
  `KmsCoreModule.start`). The owning domain implements it; KMS Core opens and reseals the values, so the root key never
  leaves the domain. `findAfter` walks the table in an order that never changes (`RootKeyValueTable` uses `id`), and
  `saveIfUnchanged` is one conditional `UPDATE`, so a request that wrote the row first wins and nothing stays locked.
  Owning domains build theirs from `RootKeyValueTable` (exported by `ce/module.ts`), expose them as
  `rootKeyReencryptors`, and `domains.ts` registers them. A table cached with its ciphertext drops the cached copy
  after a save (`RootKeyValueTable`'s `afterSave`, as `superAdminRootKeyValueTable` does). `ROOT_KEY_VALUE_TABLES`
  lists every table, and `start` refuses to boot when one has no re-encryptor, since a run that skips a table lets an
  admin retire a key it still needs.
  `root-key-value-writers.test.ts` maps every file that encrypts with the root key to its tables and fails when the
  tables it finds differ from that list. Run each re-encryptor through `describeRootKeyReencryptorContract` on
  Postgres. Declared exceptions: KMS Core re-encrypts `secret_sharing` and `smtp_oauth_refresh_tokens` itself, writing
  only the encrypted column, because their services are not domains yet; when one becomes a domain, it registers its
  own and KMS Core drops it from `kmsCoreRootKeyValueTables`. A root key value copied into a new row is resealed with
  `LiveRootKeys.reseal`, never copied as it is (`InternalKeyMaterial.archive`): the new row's id can land where the walk
  has already passed, and the copy would keep the old root key alive.
- **Re-encryption runs only after an admin starts it** (`RootKeyReencryptionService.start`), which is refused unless a root
  key is `retiring` and this pod writes with the active key. Its run is one Redis record with no expiry
  (`RootKeyReencryptionStore`); after a Redis loss nothing runs until an admin starts again. Starting queues one
  `kms-root-key-reencryption` job, keyed by the run's versions (`rootKeyReencryptionJobId`) so it is never queued
  twice. The job calls `tick` until the run is complete (`runUntilComplete`); each tick works for up to 45
  seconds under the run lock and saves the position after every batch. A tick that finds the run lock held waits for
  it first (`ROOT_KEY_REENCRYPTION_RUN_LOCK_WAIT_MS`, kept longer than the lock's TTL): a pod killed mid-tick leaves
  the lock behind, and failing those attempts would abandon the run with no `lastError`. A failed or blocked tick
  fails the attempt, and nothing queues the run again once the attempts run out: no cron drives it, and `start` on
  an unfinished run queues it again from the saved position, so never make `start` refuse a run that is still going.
  Never let a pod
  whose write key is not the run's `toVersion` touch a row: it would reseal values back to the retiring key. A table
  is complete only after a pass that found nothing on an older key; a value no root key opens is logged and left, and
  does not hold the run back.
- **Retiring a root key needs the run for that key to be complete** (`RootKeyReencryptionService.retireRootKey`); the
  complete run is the only evidence that nothing stored still needs it, so never add a way to retire that skips it. A
  tick that stops records why in `lastError`, in words the admin can act on, because the progress route
  (`getProgress`) is the only place the Server Console learns a run has stopped. `getProgress` reports only the run for
  the current retiring and active versions, and `percentComplete` stays below 100 until the run is complete, since
  the row counts are taken at the start and requests change them while it runs.

## Formats

- **The wire format is frozen**: AES-GCM `iv(12)||ct||tag(16)`; internal key blobs end in `v01`, or
  `[u32BE version]v02` once the key has been rotated; data-key and input-key blobs always end in `v01`; wrapped keys are
  `sha256(label)||key`; backups are `v1.<projectId>.secretManager.<kmsKeyId>.<base64>.<sha256hex>`; HSM blobs are
  `[iv16][CBC-PAD ct][HMAC32]`. `ce/testing/fixtures/kms-wire-format.json` holds what the previous service wrote;
  `models/wire-format.test.ts`, `services/wire-format.test.ts` and `services/wire-format.integration-test.ts` must keep
  decrypting it.
- **Values encrypted with the root key are frozen too** (`RootKeyCiphertext`): root key 1 writes raw AES-GCM with no
  trailer, byte-identical to everything stored before root key rotation, and root key 2 and later append
  `[u32BE version]r02`. A root key 1 value can end in those bytes by chance, so a trailer is only a hint: decryption
  tries the marked version, then the whole value as root key 1 (`RootKeyCiphertext.readings`). Never decide a value's
  version from the trailer alone. `testing/fixtures/root-key-ciphertext-wire-format.json` holds frozen values, including
  a root key 1 value that ends in a trailer by chance, and `models/root-key-ciphertext.test.ts` must keep reading them.
- **The env key has two formats, told apart by `isBase64EncryptionKey` (`lib/crypto/encryption-key-format.ts`)**:
  a padded base64 256-bit value (44 chars, what rotation issues and the docs tell users to generate) or a legacy
  32-byte UTF-8 `ENCRYPTION_KEY`, still accepted for existing instances. `relabelEncryptionKeyEnv` moves a base64
  `ENCRYPTION_KEY` to `ROOT_ENCRYPTION_KEY` (always under FIPS), and `env.ts`, the migration env and the legacy
  `process.env` fallback in `crypto.ts` must all call it, because a fresh database creates its root key inside a
  migration and the legacy tier reads `ENCRYPTION_KEY` as text. The relabel replaces any `ROOT_ENCRYPTION_KEY`
  already set, so never rely on the two variables holding independent keys: an older key lives only in the legacy-key
  snapshot, which migrations do not load, so a migration that decrypts legacy rows must load it explicitly.
- **The root key never leaves the domain.** Callers encrypt and decrypt with it (`encryptWithRootKey`,
  `decryptWithRootKey`, which is async and takes the caller's transaction when there is one) and get a key derived from
  it (`getCookieSigningKey`). The checks on the env key that wraps it (missing `ENCRYPTION_KEY`, its FIPS
  format) run in `RootKeyLoader`, not in `crypto.initialize`.

## Licensing and editions

- **KMS Core never calls License.** HSM: `createDomains` passes `isHsmEntitled` to `KmsCoreEeModule.create`, a getter
  so a license refreshed after boot takes effect, and an HSM root config or a switch to HSM is refused through
  `rootKeyWrapper.assertEntitled()`; migrations answer `true`. External KMS: the caller
  (`src/ee/services/external-kms/external-kms-service.ts`) checks the plan on create, update and GCP key listing;
  using an existing external key is never gated.
- **External KMS lives in `ee/`** but its rows are part of the `KmsKey` entity, owned by `KmsKeyStore`. It is two
  pieces built at different times, and nothing else in CE knows about external key management:
  - `ExternalKeyCipherService` (the `TExternalKmsHook`: assertInputsAllowed, encrypt, decrypt) is built with
    `KmsCoreEeModule` _before_ KMS Core, which calls it whenever a data key sits behind AWS or GCP. It cannot hold KMS
    Core, so CE hands it the org data-key cipher on every call. `KeyCipher` awaits `assertInputsAllowed` before it
    returns an encryptor or decryptor, never inside one: it reads the database, and a closure built on a caller's
    transaction may run after that commits.
  - `ExternalKmsService` (`TExternalKmsService`: create, update, delete, read, list, GCP key listing) is built by
    `ExternalKmsEeModule` in `domains.ts` _after_ KMS Core, from `kmsDataKeyService`. KMS Core never calls it; the
    type lives in CE only so legacy code can import it from `ce/module`.
    CE never imports `@app/ee/**` (lint). Without the hook, external keys and an HSM root config fail with a readable
    error.
- **An AWS assume-role external ID is the organization ID** (`AwsProviderInputs` in `ee/models/`), or a role could be
  pointed at another organization's trust policy. `external_kms.providerInputsVersion` records the rules a row was
  saved under: `2` binds the ID to the org, `1` (the column default, so old pods stay legacy during a deploy) sends the
  stored ID unless it names another organization or one of its projects. Every new key is written as `2`, and a
  credential change moves a legacy row to `2`. Decide these through the model, never by comparing the version in a
  service; `assertAwsInputsAllowed` (`ee/services/helpers/`) only runs the lookups the model asks for.
  `ExternalKmsService.update` checks inputs outside the transaction, before AssumeRole, and again inside `run` on the
  transaction's stores, because the project the ID names may be created meanwhile. `KmsKey.replaceProviderInputs`
  takes the key as read and refuses with `StateConflictError` if the stored inputs or version changed since.
- **Migrations and scripts** use `startStandaloneKmsCore` from `domains.ts`: every query runs on the connection it is
  given (a migration's own transaction, so KMS Core's transactions nest as savepoints), only the root key is loaded,
  and there is no cache. It returns the module; take the services from it.

## Declared exceptions

- The key columns on `organizations` (`kmsDefaultKeyId`, `kmsEncryptedDataKey`) and `projects`
  (`kmsSecretManagerKeyId`, `kmsSecretManagerEncryptedDataKey`, `kmsCertificateKeyId`) belong to tables no domain
  owns yet; `OrganizationKeyStore` and `ProjectKeyStore` write only these columns. Project create also sets
  `kmsSecretManagerKeyId` to an external key it checked with `kmsKeyService.within(tx).getKmsById`.
- `kms_keys.orgId` and `kms_keys.projectId` cascade from `organizations` and `projects`: deleting an org or a CMEK
  project removes its keys without telling KMS Core.
- `countProjectKeysInOrg` joins `projects` to count a product's keys for org stats.
- `OrganizationKeyStore.isOrganization` and `ProjectKeyStore.findOrgIdIncludingPendingDeletion` read `organizations`
  and `projects` for the external ID check. The hook gets the call's own stores as `TInfisicalIdLookup`, so a joined
  call reads its caller's transaction.

## Tests

- `ce/testing/build-kms-core.ts`: `buildInMemoryKmsCore` over `InMemoryKmsCoreStores` (load fixture rows into
  `memory` first, the root key is loaded while building) and `buildPostgresKmsCore` on an integration database, whose
  template already holds a root key wrapped with the test encryption key.
- Each store has a contract suite (`testing/*-store-contract.ts`) run against the in-memory and the Postgres store.
- Consumers use `FakeKmsCore`: the real services over in-memory stores, creating orgs and projects the first time a
  test names them, with `within()` ignoring the transaction it is handed.
- `ee/testing/FakeExternalKmsProviders` stands in for AWS and GCP.
