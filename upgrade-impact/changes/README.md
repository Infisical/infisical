# Upgrade impact fragments

A fragment is a small YAML file that tells self-hosted operators what a change means for their
upgrade. The pull request that makes the change adds the fragment, so the author who has the context
writes it and it is reviewed with the code. Each release then collects the fragments added since the
last release that has upgrade impact data into `upgrade-impact/data/releases/<version>.yaml`, which feeds the Helm chart
upgrade notes, and its release pull request deletes them from this directory. What is here is what
has not been released yet.

## When a change needs one

Add a fragment when a self-hosted operator has to do or know something to upgrade safely. The test
is the effect, not the kind of change: **would an instance that works today, or a script calling its
API, behave differently after the upgrade with nobody changing anything?** A pull request typed `fix`
or `feat` needs one when the answer is yes, and most past notes came from those: a new limit or
validation that refuses input the API used to accept, an endpoint or response field that moved, a
feature that now needs a license, a notification that reaches different people.

- **`breaking`**: an API, CLI flag, default or behavior that existing setups rely on was removed or
  changed. A new limit, validation or status code on an existing route counts.
- **`config`**: an environment variable was removed, renamed, made required, or had its default changed.
- **`deployment`**: the Docker image, required Postgres or Redis version, ports, entrypoint or startup order changed.
- **`database`**: a migration that rewrites or backfills a large table, deletes or merges data, or
  cannot be rolled back.
- **`known-issue`**: rolling back is unsafe after the upgrade, something misbehaves while pods of the
  previous version still run during a rolling deploy, or there is anything else an operator should
  check before or after upgrading.

Everything else needs none: new features and endpoints, fixes to behavior nobody could rely on,
refactors, docs, and changes that only affect Infisical Cloud. Ordinary additive migrations need none
either, because the release lists them automatically.

## Format

Run `make new-upgrade-impact-fragment NAME=<short-kebab-case-name>` from the repository root. It
creates `upgrade-impact/changes/<short-kebab-case-name>.yaml` with the fields empty. Write one file
per effect: a pull request that changes three things operators act on separately adds three files.

```yaml
category: config # breaking | config | deployment | database | known-issue
impactLevel: medium # low | medium | high
title: REDIS_URL is required at startup
description: Infisical no longer starts without REDIS_URL. Earlier versions fell back to an in-memory queue.
action: Set REDIS_URL to your Redis connection string before upgrading.
```

- `title`: what changed, in a few words.
- `description`: what is different for a running instance, written for an operator, not an
  implementer. One or two sentences.
- `action`: the exact step to take, or "No action required" with what to expect. One or two sentences.
- `impactLevel`: `high` when, without the action, the upgrade fails, loses data, or leaves the
  instance less protected with no error to show it (an auth check, token or enforcement setting that
  silently stops applying). `medium` when something stops working until the action is taken, `low`
  when it is only worth knowing.

Do not name the version the change ships in. The author cannot know it, and the release adds it.
Write "the previous version" for the one being upgraded from.

Run `make validate-upgrade-impact-fragments` to check the file.

## Examples

Each one is a whole file. The `breaking` and `known-issue` examples are adapted from notes that
shipped; the rest are illustrative, not real Infisical changes.

A new limit on an existing route, from a pull request typed `fix` (`breaking`):

```yaml
category: breaking
impactLevel: medium
title: Secret comment and metadata limits
description: The v3 and v4 secret create and update routes, single and batch, reject a secretComment over 10,000 characters and secretMetadata with more than 50 entries. Clients that resend an existing secret's unchanged fields are refused too.
action: Before upgrading, shorten secret comments over 10,000 characters and reduce secret metadata to 50 entries or fewer.
```

A changed default (`config`):

```yaml
category: config
impactLevel: high
title: Audit log retention defaults to 90 days
description: Instances that never set AUDIT_LOG_RETENTION_DAYS kept audit logs forever. They now delete logs older than 90 days.
action: To keep the old behavior, set AUDIT_LOG_RETENTION_DAYS=0 before upgrading.
```

A new runtime requirement (`deployment`):

```yaml
category: deployment
impactLevel: high
title: PostgreSQL 14 or newer is required
description: Startup migrations use syntax that PostgreSQL 13 rejects, so Infisical does not start against a 13 database.
action: Upgrade the database to PostgreSQL 14 or newer before upgrading Infisical.
```

A migration that needs planning (`database`):

```yaml
category: database
impactLevel: medium
title: Secret versions backfill runs at startup
description: The migration rewrites every row in secret_versions_v2. On tables above 10 million rows it can take over 30 minutes, and Infisical does not serve traffic until it finishes.
action: Upgrade during a maintenance window and raise your orchestrator's startup timeout so the container is not restarted mid-migration.
```

A hazard during a rolling deploy or after a rollback (`known-issue`):

```yaml
category: known-issue
impactLevel: high
title: Secret scanning deletes are unsafe while the previous version runs
description: A startup migration merges findings for the same secret value across a project's repositories into one finding. The previous version deletes a merged finding with the repository it names, along with its locations in other repositories.
action: Do not remove repositories or data sources from secret scanning while any pod still runs the previous version, including after a rollback to it. If the migration fails, retry the upgrade rather than staying on the previous version.
```

### Changes that need no fragment

- **A new optional environment variable** whose unset value keeps the old behavior. Nobody has to act.
- **A migration that adds a table, a nullable column or an index**, including one that runs outside a transaction to build the index concurrently. The release lists migrations by itself.
- **A removed endpoint that only the Infisical frontend called**, when the frontend ships in the same image.
- **A changed default that only applies on Infisical Cloud**, or behind a license flag that self-hosted instances cannot have.
- **A bug fix that makes Infisical reject input it should always have rejected**, unless working setups depended on the bug. If they did, it is `breaking`.
- **A new feature**, however large, as long as it changes nothing for an instance that does not use it. Operators find those in the changelog.

### Writing the action

The action is the line an operator follows, so it has to name the thing to change and when.

| Too vague | Specific |
|---|---|
| Review your configuration before upgrading. | Set `REDIS_URL` to your Redis connection string before upgrading. |
| Update any automation that relies on this endpoint. | Change clients that call `POST /api/v1/x` to call `POST /api/v2/x`, which takes the same body. |
| Make sure migrations complete. | If startup fails during the migration, keep the previous version running and check the migration logs before retrying. |

When there is truly nothing to do, say so and say what to expect: "No action required. The first startup after upgrading takes a few minutes longer."

### Keeping it short

A release prints each fragment as one bullet, title, description and action run together, in a list
an operator reads from top to bottom before upgrading. A long note gets skimmed, and so do the notes
around it. Write the shortest text that still lets an operator decide whether they are affected and
what to do:

- Say what changes and what to do. Leave out how the code works, why the change was made, and how
  the old behavior came about.
- Leave out cases that need no action. "Existing connections keep working" is true of most changes
  and tells nobody what to do.
- State each fact once. Do not repeat the title in the description, or the description in the action.
- Name the endpoint, variable, status code or limit, since those are what an operator searches for,
  but only the ones they need in order to act.
- When the procedure takes more than two sentences, put it on a docs page and link to it from the
  action.

| Too long | Enough |
|---|---|
| When a certificate revocation request is approved, Infisical now revokes the certificate only if the user or machine identity that requested it still exists, can still access the organization, and still has a role in the certificate's Application that can revoke or request revocation. The previous version revoked the certificate whatever had happened to the requester. When the check fails the request still shows as approved and the certificate stays active, a `cert-revocation-failed` audit event is recorded, and the requester and approvers get a notification. This also applies to requests that were pending before the upgrade. | An approved certificate revocation now runs only if the requester can still request revocation in the Application. Otherwise the request shows as approved but the certificate stays active, and the requester and approvers are notified. |
| If you use certificate revocation approval policies, check pending revocation requests whose requester has since been removed from the Application or the organization, including deleted machine identities, and after upgrading have someone who can still request revocation request it again. Automation that requests revocations has to keep its identity and its Application role until the request is approved. | After upgrading, have someone with access request again any pending revocation whose requester has left the Application or the organization. |

## Rules

- Never edit, rename or delete a fragment after its pull request merges. The release pull request
  deletes the fragments it collected. Until it merges, a released fragment is still here, and a
  moved one would be counted again while an edit would never ship. To correct a released note, edit
  that release's file under `upgrade-impact/data/releases/`. CI fails a pull request that edits or
  renames a fragment already on its base branch.
- Tick **Yes** under "Self-hosted upgrade impact" in the pull request description. CI fails when the
  box and the files disagree.
- A pull request that ticks **None** but changes env, Docker or migration files, or that deletes a
  fragment, gets a reminder comment. It does not block the pull request.
