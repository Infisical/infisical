# Secret scanning scans, findings and GitHub pull request checks

Read before changing scan triggers, `secret-scanning-v2-queue.ts`, findings, or the GitHub pull request check flow.

- A scan's `trigger` (`SecretScanningScanTrigger`) records what started it, separate from `type` (`historical` /
  `realtime`). `metadata` (jsonb) holds trigger-specific data, is parsed by trigger, and is never returned raw by
  the API.
- Queueing a full scan never calls the provider. `queueDataSourceFullScan` runs in the request and reads only the
  data source's own resources, because listing everything a connection can access (`listRawResources`) outlasts the
  request timeout on a large account. The scan job asks the provider for its one resource (`getResourceName`): it
  saves a rename there. For a scan queued from the data source's resources (`trigger` manual or resources-added) the
  job passes `applyListFilters`, and `getResourceName` then returns nothing for a resource `listRawResources` would
  leave out (GitLab: archived, outside the group, the user is no longer a member, or not the single project the data
  source is configured for), so the job closes the scan
  without a clone, a retry or an alert. Keep the two in step: a filter added to a provider's list belongs in its
  `getResourceName` too. Don't take a lookup that succeeds as proof the resource is in scope: a GitHub installation
  token reads every public repository, so the GitHub lookup also checks the repository's installation. The first scan of a resource a push added runs without those filters, because a GitLab group
  webhook also delivers subgroup projects, which the group's project list leaves out.
- `secret-scanning-v2-queue.ts` stays provider-agnostic. Provider behavior goes behind optional hooks on the data
  source factory (`getRealtimeScanReport` / `getScanReport` for reporting a scan back, `processEvent` for webhook
  events beyond pushes), never behind a provider check in the queue.
- PR checks are realtime scans with `trigger: pull-request`, gated on `isScanNewCommitsEnabled`. Webhook handlers
  only enqueue; `processGitHubPullRequestEvent` does the work. The check run is created before the scan, with the
  scan's ID as its `external_id`, which is how re-runs and skip actions find the scan.
- Every exit of a PR scan closes its check (including the stuck-scan reaper, which also fails realtime scans left
  `queued`), since a check left open blocks merging when it is required.
- A PR scan that can't finish fails its check, so an outage never lets a secret through. What GitHub's API can't
  provide (commits past the compare limit, files past the 3,000 a commit lists, a missing patch for a file over
  `MISSING_PATCH_MAX_FILE_BYTES`) is skipped and listed on the check instead, which concludes `neutral` when nothing
  else fails it, because re-running never changes those.
- A PR check skips the commits its previous check listed (`previousScan` on the payload, loaded by
  `findPreviousPullRequestScan` before the check run is created). On a push that's our check on the pull request's
  previous head (the webhook's `before`), found through GitHub; on a re-run or Skip, the scan of the check re-run.
  Don't find it by querying scan `metadata`, which has no index and grows with every check. `completeDiffScan` adds the locations that
  check matched in them (`covered`, from the `fingerprints` it saved) to what the scan matched, so the check and its
  `findingIds` still cover the whole pull request. Decide coverage from the previous check's own list
  (`previousBase...previousHead`), never from what the previous head reaches: a commit that was on the old base joins
  the pull request when its base changes, unscanned. Carry only the locations the previous check matched, never every
  location saved at a covered commit, or a value allowlisted since comes back. It builds on a check only if that one
  scanned every commit it listed (`isComplete`) with the same
  scanner version, merge commit setting and scan config (`scanSettingsDigest`); otherwise, or when GitHub can't list
  the previous check's commits, it scans the whole pull request. Anything new that changes a scan's result belongs in
  that digest. A rebase or force push needs no special case: rewritten commits have new SHAs, so they're scanned.
- Don't skip push commits GitHub marks `distinct: false`. It means the commit was pushed before, not that it was
  scanned: scanning new commits may have been off then, or the repository not yet in the data source.
- Options for how a data source scans go in its `config` (jsonb), not in new columns. Keys every type has live in
  `SecretScanningSharedConfigSchema`, which each type's config schema extends, and every key needs a default. Read
  them only through `getSecretScanningSharedConfig`: rows saved before a key existed don't have it, and the typed
  `dataSource.config` would claim they do. An update replaces the whole config, so a frontend control that changes
  one key sends the rest of the config unchanged.
- `config.isScanMergeCommitsEnabled` off skips commits with more than one parent in every realtime scan. Check parents
  before fetching a commit's diff (PR scans read them from the compare response; push payloads don't carry them,
  so GitHub reads the first `getCommit` page and GitLab and Bitbucket look the commit up), since a merge's diff
  against its first parent is everything the merged branch changed. A PR check reports skipped merges but never
  goes `neutral` for them, since they are the data source's setting, not an API limit. Full scans already skip
  merge diffs, because `git log -p` shows none.
- Fork PRs aren't scanned: they get a `skipped` check under the same name, unless the commit already has one of
  our checks (checks belong to the commit, so it would replace a real result).

## Findings

- A finding is one secret value in a project, across all its resources, and every place it was found is a row in
  `secret_scanning_finding_locations` (unique `(resourceId, fingerprint)`). Its status covers every resource: a false
  positive or ignored finding passes in every resource's pull request checks, and triage never cascades to other
  findings. The blind index is org-level, so values match across resources without decrypting.
- Nothing in the database makes a value's finding unique, because earlier releases save a finding per resource or per
  location and have to keep working after a rollback. Code that looks a value up must take the oldest finding when
  there are several, which is also the one the merge by value keeps
  (`20261126120000_merge-secret-scanning-findings-across-resources.ts`).
- Scans write findings only through `findings.persistLocations` (`secret-scanning-v2-dal.ts`), in the transaction
  that records the scan's progress. Only a location the resource didn't have can create a finding or reopen a
  `resolved` one; a rescan of history must change nothing beyond merging findings from before blind indexes. False positives and ignored findings just gain the
  location. Its locks (next item) keep two scans from both creating a finding for one value or both taking a location
  as new.
- Finding locks are taken in one order: a resource's advisory lock (`PgSqlLock.SecretScanningFindingLocations`), then
  the project's (`PgSqlLock.SecretScanningFindingValues`), then rows: the data source's, then findings
  `ORDER BY id FOR UPDATE`. Never take a resource's lock while holding the project's. `persistLocations` takes the
  project lock before writing anything whenever it saves a new location with a blind index, `findings.detachResources`
  takes only the project lock (so a resource or data source delete calls it before touching the data source row), and
  PR skips take only the row locks. Any other write that locks several findings locks them in id order too.
- A finding's locations, not `findings.resourceId`, say which resources it is in, since a finding can have locations
  in resources other than the one it names. Filters and counts by resource or data source go through the locations.
  A finding with no location at all (a copy the merge by value had no place for) is in the resource it names.
- Deleting a resource or a data source calls `findings.detachResources` first, in the same transaction. It removes the
  resources' locations, deletes findings left without one, and points the others' deprecated columns at a location
  that stays, so the cascade through `findings.resourceId` and `findings.scanId` never deletes a finding that still
  has locations elsewhere. Never rely on that cascade. Call `findings.detachResourcesInBatches` just before that
  transaction, after every check that can refuse the delete: it does the same work in bounded transactions, so a large
  delete doesn't hold the project lock every scan saving findings waits on, and the in-transaction call then only
  takes what scans saved since.
- A fingerprint is `commit:file:rule:line:column` with the scanner's own column, and full and diff scans must build
  the same one for the same leak, or a full scan sees a known leak as a new location and reopens it.
- Findings from before blind indexes existed have a NULL blind index and one location each, since no stored data holds
  the value to compute one from. A scan that matches one of their locations again knows the value, and
  `persistLocations` merges the finding into its value's finding with the merge migration's rules, or gives it the
  blind index when the value has none yet. Matches without a value (rules that match only a file's path) never get
  one, since grouping them by value would merge them all.
- `findings.resourceId`, `scanId`, `fingerprint` and `details` describe one of the finding's locations and always move
  together, so the scan always belongs to the resource. The last three are deprecated but still written:
  `persistLocations` stores the finding's first location there, so the release before locations existed keeps working
  if a deploy is rolled back. The findings API still returns them (and sorts by `author` from `details`) for clients
  built before locations. Never read them in new code; drop the columns and those fields together, in a release after
  this one has shipped.
- Location ids of migrated findings are the old finding ids, so ids saved before the merge (a PR check's
  `findingIds`) still resolve through `findings.findByIdsOrLocationIdsForUpdate`, which only returns findings with a
  location in the check's resource.
- A PR check is judged on the finding of every location the scan matched, including locations an earlier push saved,
  never only the new ones. Its counts are distinct findings. Its output lists only the scan's own locations, never
  another resource's names or paths, since a public repository's check is public. Skipping it from GitHub triages the
  whole finding, in every resource.
- A finding's `resources` (API) lists every resource it was found in, the one a list was filtered by (or its scan's)
  first, so links from a resource's alert or check open on that resource.
- Notifications are alerts on the Alerting domain (`secret-scanning.data-source` provider), bound to one data
  source each: never send email or in-app notifications from this module. A scan emits `secrets-detected` or
  `scan-failed` (`secret-scanning-v2-events.ts`) with its data source as the `resourceId`, in the transaction that
  closes it, guarded on the status update matching, so a scan the reaper already closed emits nothing.
- Close a scan only through `completeFullScan`, `completeDiffScan` or `failScan` (`secret-scanning-v2-fns.ts`), never
  with a status update from the queue. It owns the closing transaction and the alert decision, so
  an alert is emitted exactly when its scan closes; the DAL keeps only the guarded transitions (`scans.markCompleted`,
  `scans.markFailed`), and the queue keeps what runs after commit (pull request check, telemetry, audit logs).
- `secrets-detected` fires only for news (`countNewUnresolvedByScanId`): unresolved findings this scan created, plus,
  for diff scans only, findings it reopened. A known value turning up in a new place, in any
  resource, is no news and never alerts. The creating scan is the finding's `createdByScanId`, set under the advisory
  locks and never moved; never count by `scanId`, which `detachResources` points at another resource's scan, nor infer
  it from location `createdAt` (transaction start time). A resource's first full scan alerts like any other: don't
  exempt it, since a scan that found secrets and stayed silent looks broken.
- Every data source gets its alerts in the transaction that creates it: the ones its creator passed in `alerts`
  (`prepareAlertForNewResource`, which needs edit on data sources), or `SECRET_SCANNING_DEFAULT_ALERTS` when `alerts` is
  left out. Its id is chosen before that transaction so the alerts can be prepared, a KMS call, outside it. Never put
  `alerts` in an audit log as sent, since channel configs hold webhook URLs and secrets. Deleting a data source
  reaps its alerts in the delete transaction (`deleteAlertsForDeletedResource`), since alerts have no foreign key to it.
