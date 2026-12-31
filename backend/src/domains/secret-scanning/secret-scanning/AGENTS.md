# Secret Scanning

Owns data sources (a GitHub, GitLab or Bitbucket connection to scan), their resources, scans, findings and finding
locations, the project's scanner config, the provider webhooks, the GitHub pull request check, and the secret value
policy that Secrets Management asks before it saves a secret. `ee/` only.

Outside the domain, on purpose:

- Creating and picking the org's Secret Scanning project (`src/ee/services/secret-scanning-project/`), since it writes
  Projects and Access Control tables. The domain's routers mount under `inject-secret-scanning-project-id`, which fills
  in `req.internalSecretScanningProjectId`.
- V1 (`src/ee/services/secret-scanning/`), the older GitHub-only product.
- Three legacy functions, passed in through `registerLegacyPorts` before `start()`: `processNotification`,
  `recordScanCompleted` and the system actor. `processNotification` runs only for a job a v0.167.15 or older pod queued;
  nothing here queues one.

**Declared exception:** `DataSourceStore.findNamesInOrg` joins `projects`, so an alert only names data sources of its
own org.

Queue, job, cron, Redis key and advisory lock names are shared with pods of the previous release during a deploy. Never
rename one; tests check them against literal values.

## Scans

- `Scan` owns the status changes: `Scan.start`, `recordProgress`, `complete` and `fail` return the statuses a change
  starts from, and `scanStore.transition` applies it only when the scan is in one of them. A closed scan never reopens.
- Close a scan only through `ScanOutcome` (`completeFullScan`, `completeRealtimeScan`, `failScan`). It owns the closing
  transaction and the alert decision, so an alert goes out only if the scan really closed. What runs after commit (pull
  request check, telemetry, audit logs) stays with the caller.
- A scan's `trigger` records what started it, separate from its `type` (`historical` / `realtime`). `metadata` (jsonb)
  holds trigger-specific data, is parsed by trigger, and is never returned raw by the API.
- Queueing a full scan never calls the provider. `ScanScheduler.scheduleFullScans` runs in the request and reads only
  the data source's own resources, because listing everything a connection can access (`listResources`) outlasts the
  request timeout on a large account. The job asks the provider for its one resource (`findResourceName`) and saves a
  rename.
- A manual or resources-added scan passes `applyListFilters` (`Scan.appliesListFilters`), and `findResourceName` then
  returns nothing for a resource `listResources` would leave out, so the job closes the scan without a clone, a retry or
  an alert. Keep the two in step: a filter added to a provider's list belongs in its `findResourceName` too. The first
  scan of a resource a push added runs without those filters, because a GitLab group webhook also delivers subgroup
  projects, which the group's project list leaves out.
- A lookup that succeeds doesn't prove the resource is in scope: a GitHub installation token reads every public
  repository, so the GitHub lookup also checks the repository's installation.
- `services/scan-execution/` stays provider-agnostic. Provider behavior goes behind `TScanProviderClient`, never behind
  a provider check.
- Clones, scans and provider calls never run inside a transaction. When the save a provider change was made for fails,
  try to undo that change, and log a failed undo without hiding the save's own error.
- Options for how a data source scans go in its `config` (jsonb), not in new columns. Keys every type has live in
  `SecretScanningSharedConfigSchema`, and every key needs a default. Read them only through
  `getSecretScanningSharedConfig`: rows saved before a key existed don't have it, whatever the type says. An update
  replaces the whole config, so a frontend control that changes one key sends the rest unchanged.
- `isScanMergeCommitsEnabled` off skips commits with more than one parent in every realtime scan. Check parents before
  fetching a commit's diff, since a merge's diff against its first parent is everything the merged branch changed. Full
  scans already skip merge diffs, because `git log -p` shows none.
- Don't skip push commits GitHub marks `distinct: false`. It means the commit was pushed before, not that it was
  scanned.

## GitHub pull request checks

- A check is a realtime scan with `trigger: pull-request`, gated on `isScanNewCommitsEnabled`. Webhook handlers only
  enqueue; `GitHubChecksService.processEvent` does the work. The check run is created before the scan is saved, with the
  scan's ID as its `external_id`, which is how re-runs and skip actions find the scan.
- Every exit of the scan closes its check, including the stuck scan reaper, since an open check blocks merging when it
  is required. The reaper fails realtime scans left `queued` too, since only a queued full scan can be sent again. A
  scan that can't finish fails its check, so an outage never lets a secret through.
- What GitHub's API can't provide (commits past the compare limit, files past `COMMIT_MAX_LISTED_FILES`, a missing patch
  for a file over `MISSING_PATCH_MAX_FILE_BYTES`) is skipped and listed on the check, which concludes `neutral` when
  nothing else fails it, because re-running never changes those. Skipped merge commits are reported but never make it
  `neutral`, since they are the data source's setting.
- A check skips the commits its previous check listed (`previousScan`, found by `findPreviousScan` before the check run
  is created). On a push that is our check on the pull request's previous head, found through GitHub; on a re-run or
  Skip, the scan of that check. Don't find it by querying scan `metadata`, which has no index.
- It builds on a previous check only if that one scanned every commit it listed (`isComplete`) with the same scanner
  version, merge commit setting and scan config (`scanSettingsDigest`), and GitHub can still list that check's commits;
  otherwise it scans the whole pull request. Anything new that changes a scan's result belongs in that digest.
- Decide coverage from the previous check's own list, never from what the previous head reaches: a commit that was on
  the old base joins the pull request when its base changes, unscanned. Carry over only the locations the previous check
  matched (`coveredFingerprintsLeft`), into both the result and the saved `findingIds`, never every location saved at a
  covered commit, or a value allowlisted since comes back.
- A check is judged on the finding of every location the scan matched, including ones an earlier push saved. Its counts
  are distinct findings. Its output lists only the scan's own locations, never another resource's names or paths, since
  a public repository's check is public.
- Skipping from GitHub triages the whole finding, in every resource.
- Fork pull requests aren't scanned: they get a `skipped` check under the same name, unless the commit already has one
  of our checks (checks belong to the commit, so it would replace a real result).

## Findings

- A finding is one secret value in a project, across all its resources, and every place it was found is a finding
  location (unique by resource and fingerprint). Its status covers every resource: a false positive or ignored finding
  passes in every resource's checks, and triage never cascades to other findings. The blind index is org-level, so
  values match across resources without decrypting.
- Nothing in the database makes a value's finding unique, because earlier releases save a finding per resource or per
  location. Code that looks a value up takes the oldest finding when there are several, as the merge migration
  (`20261126120000_merge-secret-scanning-findings-across-resources.ts`) does.
- Scans write findings only through `findingStore.persistLocations`, in the transaction that records the scan's
  progress. Only a location the resource didn't have can create a finding or reopen a `resolved` one; false positives
  and ignored findings just gain the location. The rules are in `models/finding-merge.ts`.
- Locks are taken in one order: the resource's advisory lock, then the project's (`SECRET_SCANNING_LOCK_IDS`), then
  findings by ID. Never take a resource's lock while holding the project's, and take the project's before writing
  anything. `detachResources` takes only the project's, so a delete calls it before touching the data source row. A PR
  skip takes only row locks. Any other write that locks several findings locks them in ID order too.
- A finding's locations, not its `resourceId`, say which resources it is in. Filters and counts by resource or data
  source go through the locations. A finding with no location at all is in the resource it names.
- Deleting a resource or a data source calls `detachFindingsInBatches` after every check that can refuse the delete,
  then `findingStore.detachResources` first in the delete's own transaction. It deletes findings left without a location
  and points the others at one that stays. Never rely on the foreign key cascade, which would delete findings still
  found elsewhere.
- A fingerprint is `commit:file:rule:line:column` with the scanner's own column, and full and realtime scans must build
  the same one for the same leak, or a full scan sees a known leak as new and reopens it.
- Findings from before blind indexes have a NULL one and a single location. A scan that matches that location again
  knows the value, and `persistLocations` merges the finding or gives it the index. Matches without a value (rules that
  match only a file's path) never get one, since grouping them by value would merge them all.
- `resourceId`, `scanId`, `fingerprint` and `details` on a finding describe one of its locations and always move
  together. The last three are deprecated but still written, so a rolled back deploy keeps working, and still returned
  (and sorted by `author` from `details`) for older clients. Never read them in new code, and drop the columns and API
  fields together.
- Location IDs of migrated findings are the old finding IDs, so IDs saved before the merge still resolve through
  `listByIdsOrLocationIdsForUpdate`, which only returns findings with a location in the check's resource.
- A finding's `resources` (API) lists every resource, the one the list was filtered by (or its scan's) first, so a link
  from a resource's alert or check opens on that resource.

## Alerts

- Notify only through Alerting (`SecretScanningAlertProvider`), bound to one data source each, so both events name the
  data source as their `resourceId` (`services/helpers/scan-events.ts`). Never send email or in-app notifications from
  this domain.
- `secrets-detected` fires only for news (`countNewUnresolvedByScanId`): unresolved findings the scan created, plus, for
  realtime scans, ones it reopened. A known value in a new place is no news otherwise. The creating scan is the
  finding's `createdByScanId`, which never moves; never count by `scanId`, which `detachResources` moves, nor by a
  location's `createdAt`. A resource's first full scan alerts like any other.
- Every data source gets its alerts in the transaction that creates it: the ones passed in `alerts` (even an empty list
  needs edit on data sources), or `SECRET_SCANNING_DEFAULT_ALERTS`. Its ID is chosen before that transaction so the
  alerts, which need KMS, can be prepared outside it. Never put `alerts` in an audit log as sent, since channel configs
  hold webhook URLs and secrets.
- Deleting a data source reaps its alerts in the delete transaction, since alerts have no foreign key to it.
