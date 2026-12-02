# Secret scanning scans, findings and GitHub pull request checks

Read before changing scan triggers, `secret-scanning-v2-queue.ts`, findings, or the GitHub pull request check flow.

- A scan's `trigger` (`SecretScanningScanTrigger`) records what started it, separate from `type` (`historical` /
  `realtime`). `metadata` (jsonb) holds trigger-specific data, is parsed by trigger, and is never returned raw by
  the API.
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
- A PR check skips the commits its pull request's last completed check listed (`previousScan` on the payload, found
  by `findPreviousPullRequestScan` before the check run is created), and `completeDiffScan` adds that check's saved
  findings at them (`covered`) to what the scan matched, so the check and its `findingIds` still cover the whole pull
  request. Decide coverage from the previous check's own list (`previousBase...previousHead`), never from what the
  previous head reaches: a commit that was on the old base joins the pull request when its base changes, unscanned.
  Carry only the previous check's `findingIds`, never every location saved at a covered commit, or a value allowlisted
  since comes back. It builds on a check only if that one scanned every commit it listed (`isComplete`) with the same
  scanner version, merge commit setting and scan config (`scanSettingsDigest`); otherwise, or when GitHub can't list
  the previous check's commits, it scans the whole pull request. Anything new that changes a scan's result belongs in
  that digest. A rebase or force push needs no special case: rewritten commits have new SHAs, so they're scanned.
- A GitHub push to an open pull request's branch (`isOpenPullRequestHead` on the pushed head) is left to that pull
  request's check, which scans the same commits. It's skipped only when the repository has had a completed pull request
  check (`hasPullRequestChecks`, set by the webhook): an installation without the Checks permission gets no checks, so
  its pushes must still be scanned.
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

- A finding is one secret value in one resource, and every place it was found is a row in
  `secret_scanning_finding_locations` (unique `(resourceId, fingerprint)`). Triage lives on the finding only and never
  cascades to other findings, including ones with the same value in other resources.
- Nothing in the database makes a value's finding unique, because the release before locations existed saves a
  finding per location and has to keep working after a rollback. Code that looks a value up must take the oldest
  finding when there are several.
- Scans write findings only through `findings.persistLocations` (`secret-scanning-v2-dal.ts`), in the transaction
  that records the scan's progress. Only a location the resource didn't have can create a finding or reopen a
  `resolved` one; a rescan of history must change nothing. False positives and ignored findings just gain the
  location. It takes a per-resource advisory lock (`PgSqlLock.SecretScanningFindingLocations`) first, so a diff scan
  and a full scan of one resource can't both create a finding for one value (no unique index keeps one finding per
  value, so the previous release still works after a rollback) or both take a location as new.
- A fingerprint is `commit:file:rule:line:column` with the scanner's own column, and full and diff scans must build
  the same one for the same leak, or a full scan sees a known leak as a new location and reopens it.
- Findings from before blind indexes existed have a NULL blind index and one location each, and stay that way. So do
  matches without a value (rules that match only a file's path), since grouping them by value would merge them all.
- `findings.scanId`, `fingerprint` and `details` are deprecated but still written: `persistLocations` stores the
  finding's first location there, so the release before locations existed keeps working if a deploy is rolled back.
  The findings API still returns them (and sorts by `author` from `details`) for clients built before locations. Never
  read them in new code; drop the columns and those fields together, in a release after this one has shipped.
- Location ids of migrated findings are the old finding ids, so ids saved before the merge (a PR check's
  `findingIds`) still resolve through `findings.findByIdsOrLocationIds`.
- A PR check is judged on the finding of every location the scan matched, including locations an earlier push saved,
  never only the new ones. Its counts are distinct findings.
- Notifications are alerts on the shared alert module (`secret-scanning.data-source` provider), bound to one data
  source each: never send email or in-app notifications from this module. A scan emits `secrets-detected` or
  `scan-failed` (`secret-scanning-v2-events.ts`) with its data source as the `resourceId`, in the transaction that
  closes it, guarded on the status update matching, so a scan the reaper already closed emits nothing.
- Close a scan only through `completeFullScan`, `completeDiffScan` or `failScan` (`secret-scanning-v2-fns.ts`), never
  with a status update from the queue. It owns the closing transaction and the alert decision, so
  an alert is emitted exactly when its scan closes; the DAL keeps only the guarded transitions (`scans.markCompleted`,
  `scans.markFailed`), and the queue keeps what runs after commit (pull request check, telemetry, audit logs).
- `secrets-detected` fires only for news: unresolved findings this scan created (`countUnresolvedCreatedByScanId`),
  plus, for diff scans only, findings it reopened. The creating scan is the finding's `scanId`, set under the
  resource lock; never infer it from location `createdAt` (transaction start time), and keep that column when the
  rollback-only finding columns go. A new location of a finding that's still unresolved was already alerted on. A
  resource's first full scan alerts like any other: don't exempt it, since a scan that found secrets and stayed silent
  looks broken.
- Every data source gets its alerts in the transaction that creates it: the ones its creator passed in `alerts`
  (`prepareAlertForNewResource`, which needs edit on data sources), or `SECRET_SCANNING_DEFAULT_ALERTS` when `alerts` is
  left out. Its id is chosen before that transaction so the alerts can be prepared, a KMS call, outside it. Never put
  `alerts` in an audit log as sent, since channel configs hold webhook URLs and secrets. Deleting a data source
  reaps its alerts in the delete transaction (`deleteAlertsForDeletedResource`), since alerts have no foreign key to it.
