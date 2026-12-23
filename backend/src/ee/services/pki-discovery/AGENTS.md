# Certificate discovery backend

Invariants for `pki-discovery-*` and `pki-installation-*` that the code doesn't state on its own.

- A discovery job (`pki_discovery_configs`) has a `discoveryType`: `network` (TLS handshakes, optional job
  gateway), `linux-server` (files over SSH), `windows-server` (the LocalMachine certificate store over
  WinRM), `kubernetes` (`kubernetes.io/tls` secrets through the Kubernetes API) or `aws-acm` (AWS Certificate
  Manager through AWS connections). Every type records its run through `pki-discovery-scan-run-fns.ts` and parses
  certificates with `parseCertificateDer`.
- Linux Server jobs never have their own gateway. Each SSH connection must use a gateway or pool, and the
  gateway (`packages/gateway-v2/certscan/` in the CLI repo, RPC `/v1/scan-certificates`) lists, reads and parses
  the files. Private keys never reach the backend. Old gateways lack `capabilities.certificateScan` and get an
  "update the gateway" message.
- Windows Server discovery follows the same rules over WinRM connections: RPC `/v1/scan-certificates` on the
  WinRM ALPN, capability `windowsCertificateScan`. The gateway always reads `CA` and `Root` to build chains, but
  only returns certificates from the requested stores. Installations are `os_store`, keyed on
  `Cert:\LocalMachine\<store>\<thumbprint>` instead of a file path, and never take a password.
- Kubernetes discovery follows the same rules over Kubernetes connections, one per cluster: RPC
  `/v1/scan-kubernetes-certificates` on the Discovery ALPN, capability `kubernetesCertificateScan`. The
  Kubernetes API cannot return a TLS secret without its key, so the gateway lists the secrets and returns
  only certificates; never list secrets from the backend, not even for a connection that has a token. A TLS
  secret's certificate is imported whether or not it is a CA, and there is no standalone CA option.
- Every type but `network` runs through `executeHostScan` in `pki-discovery-host-scan-fns.ts`. A new type supplies one
  `THostScanDefinition` (label, app, `runsOn`, schema, per-connection scan) and adds it to `HOST_DISCOVERY_TYPES` in
  `pki-discovery-host-types.ts`, the one registry the service validates and the queue dispatches from. A type with
  `runsOn: { kind: "gateway" }` scans through `resolveScanConnection` and `runGatewayScan`; a `runsOn: { kind: "backend" }`
  type (ACM) calls the cloud API itself, and the service never checks gateways for it and refuses a job gateway.
- `countTargets` counts a run's targets: each entry of a connection's `scannedTargets`, or one for a connection without
  them. `targetsScannedCount` is the total, `targetsFailedCount` the ones not read and saved completely: marked
  `failed`, `partial` or `ignored`, or a connection with a `failure` or `isReadInPart`. Something is read in part when it was denied, failed, couldn't be saved or
  was cut off by a limit, so a later scan could do better. `network` counts only endpoints with something unsaved. A certificate no scan can add (withheld by AWS, a duplicate serial
  number, deleted from the inventory, unparsable) doesn't count, or the wait below would never start. A scan is Failed only when
  every connection returns a `failure`. A type returns one when it
  read nothing of the connection, or when it dropped what it read because the job changed during the scan, and puts
  partial problems in `issues` or `placedIssues`. ACM drops per region: a region read while the job changed is recorded
  in `scannedTargets` as `ignored`, never `complete`, and the connection fails when none of its regions was saved and at
  least one was ignored. Never complete a scan that saved nothing because the job changed: a completed scan that read every
  target completely refuses manual scans for 24 hours. A type whose
  problems happen per place (ACM's regions) returns them as `placedIssues`, which `buildHostScanMessage` merges into
  one line per reason across places and connections; `issues` lines are shown as they are.
- Never drop something a scan found without counting its target and adding a note. `canSaveLater`
  (`pki-discovery-scan-fns.ts`) is the only place that decides whether a certificate that wasn't saved counts, and every
  type asks it. Types without `scannedTargets` save each item through `trackConnectionSaves` and return its `outcome()`;
  ACM uses `noteUnsaved`, in `writeAcmPair` and in `settleAcmRun`.
- A worker that dies leaves its job Pending or Running, so never decide on `lastScanStatus` alone. A scan is in flight only
  while it was also queued under 20 hours ago: use `isScanInFlight` with `splitAbandonedClaims` for a row in hand, and `IN_FLIGHT_SCAN_STATUSES`,
  `SCAN_QUEUED_AT` and `lostScanCutoff` in SQL. Only a claim, its release and `startScanRun` write `lastScanQueuedAt`.
  Never time a scan by `updatedAt`: every write moves it, even a gateway's deletion clearing `gatewayId`.
- An ACM scan starts no new reads after 16 hours (`ACM_READ_TIME_LIMIT_MS`), which leaves it time to write before the
  20-hour limit (`LONGEST_SCAN_MS`) calls it lost. Change one only with the other.
- Never return a job or a run with its raw status: pass a job through `$toJobResponse` and a run through `settleScanRun`,
  which report a lost scan as `failed`, or the two disagree about one scan. `settleScanRun` also reports an unfinished run
  as lost once the job has a newer one, unless the job still names it (`hasNewerRun`, which the history DAL reads with the
  row), since the queue restarts a scan whose worker died as a new run. Never write that to the row: the old worker can still save its real result.
- `runDiscoveryScan` (`pki-discovery-queue.ts`) owns a queued scan from its claim to its recorded outcome. Put anything new
  that can throw inside its `try`, and let an executor throw a `BadRequestError` a user can read rather than record a
  failure itself. It makes the run's ID before the run starts, so `failScanRun` finds a run whose start committed but whose
  reply was lost.
- `splitAbandonedClaims` is the one answer to which scans are in flight, for scan-state, the job responses, Run scan and
  the daily pass. Never decide on `isScanInFlight` alone, or a job shown as failed isn't scanned. It leaves out an abandoned claim: a Pending job nothing has written to for a minute, with no queue job left to
  run it. `claimScanSlot` takes those as proof and checks them again under its lock. Any doubt (the queue can't be read, or
  the claim never had a time) counts as in flight.
- `hasQueuedScan` finds a scan's queue job by its ID, so every such ID must keep starting with `scanJobIdPrefix`. The
  previous release ends it with the time it added the job and claims without writing `lastScanQueuedAt`, so neither the
  exact ID nor that column shows its claims; the ID prefix and `updatedAt` do.
- When a job last scanned comes from its history (`findScanTimes`, `findDueForScan`), never from the job's `lastScannedAt`
  column: the previous release writes a failed scan's time there. The column is still written for a rollback.
- `manualScanWait` is the only owner of the 24-hour wait between manual scans, for Run scan and for
  `manualScanAvailableInSeconds`. Only a completed scan with `targetsFailedCount` 0 starts it. The scheduler uses the last
  completed scan, whatever it missed.
- Everything a create, update or delete response needs is loaded before the write (`$loadJobContext`), and
  `$toJobResponse` is synchronous, so a saved request is never reported as failed.
- `GET /scan-state` and an installation's `GET /:installationId/rescan-state` write no audit event, because pages poll them.
  Never poll an audited discovery or installation route: refetch it when the state route changes.
- rescan-state's `isRescanInFlight` comes from the rescan queue (`hasQueuedRescan`), never from `lastCheckedAt`: any scan of
  the installation moves that, so it would end the wait on another scan's result. Its `lastCheckedAt` only tells whether a
  rescan that ended saved anything, so read the queue before the row, and write it on every outcome of a rescan. Keep `rescanJobIdPrefix` unchanged, or a rescan another
  release queued isn't found, and count a queue that can't be read as in flight.
- Rescans of one installation can run side by side and end in any order. A rescan dates its writes from before it read the
  installation, and writes nothing once a newer password is saved (`isPasswordNewer`), so the newest one's result stays.
- A read that a polled state route triggers once must come from the same node as that route, the primary, names and counts
  from other tables or services included. The page doesn't ask again, so a replica that is behind leaves it stale.
- scan-state's `lastFinishedScan` is a digest of every scanned job's row, so each recorded outcome has to move its job's
  `updatedAt`. `recordScanOutcome` does that even when a newer run owns the job and the outcome isn't shown on it.
- A job's scan state belongs to the run named in `lastScanJobId`, because a scan taken for lost can still be alive beside
  the run that replaced it. Write a scan's outcome to the job only through `recordScanOutcome`, never `updateById`: the
  older run then ends only its own history row.
- A claim is known by the `lastScanQueuedAt` that `claimScanSlot` returns. It travels in the queued job as `claimedAt` and
  back to `releaseScanClaim`, so a run or release touches only its own Pending job. A scheduled run holds no claim and
  sends `null`, unless it takes over an abandoned one; leaving `claimedAt` out means an earlier release queued the job, which may fail any claim.
- Host scans take a per-connection slot (`connectionAccessService.tryClaimJobSlot`), shared with PKI syncs.
- Nothing raw reaches users: gateway, transport and file errors map to product messages; raw text is logged.
- Installation identity is `hostIdentifier` (connection host, plus `:port` unless it is the protocol default: 22 for SSH, 5985 or 5986 for WinRM over HTTP or HTTPS) + real path + gateway or
  pool id. The name is `<hostname>:<path>`, or `<hostIdentifier>:<path>` without a hostname, and never affects
  identity.
- A Kubernetes installation's identity is the cluster ID (the UID of the `kube-system` namespace, read on every
  scan) + namespace + secret name (`computeKubernetesSecretFingerprint`). Keep the gateway and pool id out of
  it: a redeployed gateway gets a new id, and the same cluster can be reached through several connections.
  `clusterName` is the connection's name and never affects identity. A name the scan generated (it ends with the
  secret's path) follows it; a name the user set is kept.
- `parseCertificateDer` names algorithms through `extractCertificateAlgorithms`, the same helper import uses, so
  discovered certificates carry the `CertKeyAlgorithm` values (`RSA_2048`, `EC_prime256v1`, `ML-DSA-65`) the PQC views
  and the Algorithm filter match on. Do not reintroduce a discovery-only mapping.
- A scan that finds an existing `source = discovered` certificate refreshes its key and signature algorithms when they
  differ; certificates from any other source are never rewritten by discovery.
- Linux and Windows scans only add or refresh certificate links, never remove them. A certificate that left a file
  keeps its old `lastSeenAt`.
- Kubernetes and ACM scans remove, each only per scope it read completely, through `removeStaleInstallations` (which
  deletes with `lastSeenBefore` the scan's start, audits `DELETE_PKI_INSTALLATION` and counts the removal) with a
  `removableInBatch` that re-reads the job with `findByIdForShare`. Removal is project-wide, whichever job found the row.
  - Kubernetes: a secret read whole replaces its installation's certificate links, and
    `removeMissingKubernetesSecrets` deletes the cluster's installations whose secret is gone or holds no certificate.
    It acts only on a scope the gateway reports as `ok` (every page listed); `partial`, `forbidden`, `failed`,
    `skipped` and any status the backend does not know remove nothing, and a secret that is listed but unreadable
    keeps its installation.
  - ACM: the reader (`pki-discovery-aws-acm-reader.ts`, the only importer of `@aws-sdk/client-acm` here) returns one
    snapshot per account and region that is `complete`, `partial` or `failed`; only `selectAcmInstallationsToRemove`
    decides what is gone, and it takes a `TCompleteAcmPairSnapshot`, so a partial read can't reach a delete. A row is
    removed when its ARN is in no certificate's `InUseBy` and in no certificate of the snapshot, which leaves out a
    certificate ListCertificates no longer returns and one DescribeCertificate reports as gone. A revoked certificate
    is in the snapshot until it is deleted from ACM, so its rows stay. Links are
    replaced only from a complete read where every certificate the location serves is known.
- An ACM installation's identity is (aws, account ID, region, ARN) (`computeAwsAcmFingerprint`), never the connection,
  so two connections to one account write the same rows. A CloudFront ARN has no region and is keyed under
  `us-east-1`. Rows use `locationType: cloud` with `locationDetails.kind` from `PkiCloudLocationKind`: one per ACM
  certificate and one per resource in its `InUseBy`, linked to every certificate it serves (SNI).
- `locationDetails.inUse` (whether `InUseBy` named anything) is only on an ACM certificate's own row, never on a
  resource's. Names are `<region>:acm/<domain> (<start of the certificate ID>)` for certificates and
  `<region>:<resource> (<account>)` for resources, at most 64 characters with the suffix kept whole, and never affect
  identity.
- A certificate someone deleted from the inventory is never added again and doesn't count as found: the import returns
  `deletedFromInventory`. Certificate Cleanup deletes too, so adding it back would repeat on every scan.
- Discovery inserts a certificate as `active`, or as `revoked` when the ACM entry it came from is REVOKED; expiry comes
  from `notAfter` at read time. The one status change it makes to a certificate already in the inventory is to `revoked`,
  through `revokeDiscoveredCertificate` (`pki-discovery-revocation-fns.ts`): one conditional update that skips a
  certificate that isn't `source = discovered`, is deleted or is already revoked. Never write a status anywhere else,
  and never un-revoke, whatever ACM says later.
  - Insert an already revoked certificate as Revoked in one write. Inserted as Active and revoked after, a failure in
    between leaves it to the next scan, which announces an old revocation.
  - Announce (audit event and revocation alerts) only when the update changed the row and the run didn't insert the
    certificate (`insertedStatus` in `importsByFingerprint`), or a first scan of an account alerts once per old
    revocation. The run can insert one as Active when another ACM entry holds it unrevoked.
  - Apply the revocation after every import outcome, cached ones included: another ACM entry, region or account can
    hold the same certificate unrevoked.
  - An ARN is a place, not a certificate: a renewal or reimport puts another certificate under it. When a read returned an
    entry's body, only that body's fingerprint may link it: if the import refused the body (`duplicateSerial`, `notSaved`,
    `deletedFromInventory`), the entry links nothing in this run, not even through another connection that was denied the
    body. A refusal is remembered for the run by serial number, validity dates and the refused body's fingerprint: an entry
    without a body that matches the serial number and dates links and revokes nothing either, unless the run imported that
    same body elsewhere, before or after. Another body's import never clears it. Only an entry whose body no read returned falls back to the identity AWS describes. Never carry a certificate ID
    from one read to another by ARN, and never match on the installation's links.
  - That fallback (`findCertificatesByIdentity`) runs in batches against the project's live certificates, whichever way they
    got there (a discovered one first); anything but exactly one match is no match. Linking needs the serial number and both
    validity dates to match. Revoking needs the domain to match too, because a serial number and dates can be shared by two
    certificates and discovery never un-revokes. An entry that isn't revoked but couldn't be downloaded is linked and
    never changes status.
  - An installation is written once, when every certificate ID it needs is final: `savePairInstallations` leaves the ones
    that link an entry read without its certificate (its own row and its `InUseBy` resources) to `settleRun`, which runs
    after every connection is written, because any other entry of the run can still import the certificate. Both write
    through `saveAcmInstallations`.
  - What waits is kept per account and region, not per read. A later partial read through another connection adds its
    links to a waiting installation and never replaces or drops it, and a later complete read replaces all of it.
    Links are replaced only when one complete read named every certificate of the location and all are known, and a
    waiting row's details (`inUse`) come from that complete read when there is one.
  - Only an entry ACM withholds for its revoked state gets the note to delete it from ACM. A denied, throttled or failed
    download keeps its own message.
- Connection IDs in every target schema are lower-cased on parse, because Postgres returns them lower case and the scan
  and `acmPairStillScanned` compare them as strings. Jobs saved before that can still hold upper-case IDs, so read a
  saved job's IDs through its schema or `hostConnectionIds` (`pki-discovery-service.ts`), never off `targetConfig`.
- Keystore passwords live on the installation (`encryptedCredentials`), never on the job, and are never returned
  (`sanitizePkiInstallation`). They are looked up by installation identity, not by the connection that found the
  file. Only PKCS#12 takes a password.
- Setting a password queues a single-file rescan on the `PkiDiscoveryRescan` queue (`pki-discovery-rescan-fns.ts`),
  which reads the installation from the primary.
