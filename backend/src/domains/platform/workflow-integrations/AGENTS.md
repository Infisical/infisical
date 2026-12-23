# Workflow Integrations domain

An org's Slack and Microsoft Teams app installs, and posting to their channels. Owns `workflow_integrations`,
`slack_integrations` and `microsoft_teams_integrations` (`WorkflowIntegrationStore`, one model across the three tables,
which share the id). Depends on Organizations (org Settings permission), KMS Core (the org data key that encrypts bot
tokens) and Instance Config Core (the instance's Slack and Teams app credentials).

**It knows how to install and how to post. Products decide when, where and what.** A product keeps its own "post this
event to these channels" settings keyed by an integration id (Secret Manager's project chat config, PAM's folder
notification configs, Alerting's `slack-app` channel), renders the message, and calls
`chatDeliveryService.post({ orgId, integrationId, message: ChatMessage.slack(...) | ChatMessage.microsoftTeams(...),
channelIds, teamId?, limits? })`. Never add product vocabulary (event names, wording, URLs into a product) here.

Slack also offers approver DMs (Approvals is the one caller): `slackDirectMessageReadiness`, `sendSlackDirectMessage`
(finds the Slack user by email, opens the DM and posts), `findSlackUserByEmail`, `postSlackEphemeral` and
`openSlackModal` on `chatDeliveryService`, and Slack's interactivity callback at `POST /slack/interactions`. PAM's
`/infisical pam` command (`ee/services/pam-slack-request/`) adds `updateSlackModal`, `findSlackUserEmail` and
`sendSlackDirectMessageToUser`, and Slack's slash command callback at `POST /slack/commands`.

| Piece                                                                  | Holds                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `models/workflow-integration.ts`                                       | `WorkflowIntegration`: slug, description, status, and the provider's install (`SlackInstallation` or `MicrosoftTeamsInstallation`). A Slack install starts installed, a Teams one pending until the bot is in the tenant |
| `models/microsoft-teams-installation.ts`                               | Tenant, catalog app id and the cached Graph and Bot Framework tokens; `cachedToken(kind, now)` refuses a token with five minutes or less left                                                                            |
| `models/slack-installation.ts`                                         | Team, bot ids, the encrypted bot token and `botScopes`; `canSendDirectMessages()` is whether the install holds `SLACK_DIRECT_MESSAGE_BOT_SCOPES`                                                                         |
| `models/chat-message.ts`                                               | `ChatMessage`, a message already rendered for one provider                                                                                                                                                               |
| `clients/slack/`, `clients/microsoft-teams/`                           | The Slack SDKs, Entra/Graph/Bot Framework calls and the Teams bot (`MicrosoftTeamsBot`, the `CloudAdapter`, process state). They map provider errors into `ChatPostFailure`                                              |
| `services/workflow-integration/`                                       | `listByOrg` for the org's list route; `findInOrg` / `listInOrg` for products checking an id they store                                                                                                                   |
| `services/slack-integration/`, `services/microsoft-teams-integration/` | Install flows and the integration routes                                                                                                                                                                                 |
| `services/chat-delivery/`                                              | `post`, `update`, and the Slack DM, lookup, ephemeral and modal calls                                                                                                                                                    |
| `services/slack-interactions/`                                         | Slack's request signature check, the registered interaction handlers (routed by `prefix`) and slash command handlers (`registerCommand`)                                                                                  |
| `router/`                                                              | `/api/v1/workflow-integrations`, `/slack/*` and `/microsoft-teams/*`, taking its services as `TWorkflowIntegrationsRouterDeps`                                                                                           |

## Rules

- **Posting never throws for a channel.** `post` tries every channel in order and returns each one's outcome
  (`delivered`, or a `ChatPostFailure` with the provider's own code in `providerError`), or `{ integrationMissing: true }`
  when the id is not an integration of the org or of the message's provider. Callers that
  cannot wait (alert dispatch) pass `limits`, which also turns a rate limit into an immediate `RateLimited`.
- **Ask for the DM scopes only when the instance's Slack app has a signing secret** (`slackInstallScopes`). Requesting
  a scope the Slack app lacks fails the install, and the signing secret is also what verifies clicks. An install
  without them answers `NeedsReconnect` (or `InstanceNotConfigured` with no secret) from `slackDirectMessageReadiness`.
- **Only a confirmed full member counts as the owner of an email.** `SlackClient.lookupUserByEmail` treats deleted
  users, bots, guests and unconfirmed emails as no user, because a DM to that account would put decision buttons in
  someone else's hands.
- **`POST /slack/interactions` must keep its path, raw-body parser and signature check.** Operators' Slack apps point
  their Interactivity Request URL at it. `slackInteractionService.acknowledge` answers with the handler's
  `immediateResponse` when it has one (modal field errors) and otherwise runs `handle` after the acknowledgement,
  because Slack drops a click it hasn't heard back about within 3 seconds. Each handler owns an action and callback id
  `prefix` (`approval_`, `pam_`); registering one that overlaps another throws. Name every new action and view id with
  the handler's prefix, or it reaches no handler.
- **A Slack team belongs to no org, so `POST /slack/commands` never picks one.** Several orgs can turn slash commands on
  for the same team, and the handler gets one integration per org (`listSlackWithSlashCommandsByTeamId`, only installs
  holding `SLACK_COMMAND_BOT_SCOPES`). It must route by the Slack user's own memberships, and never act in or name an
  org the user isn't an active member of. The instance admin's `slackCommandsEnabled` gates asking for the `commands` scope, for
  the same reason as the DM scopes, and also refuses every command; a handler re-checks both switches on each later
  click and submission, since either can be turned off while a modal is open. Handlers run after the acknowledgement, so they open modals with the trigger id
  right away (it expires in 3 seconds) and do slow work after.
- **A reinstall URL's `returnTo` must be a path in the integration's org** (`isReturnPathInOrg`), checked when the URL
  is made and again when Slack redirects back, so the redirect can't be pointed at another org or site.
- **Another org's integration reads as missing** in `findInOrg`, `listInOrg` and every `chatDeliveryService` call. The integration routes look an
  id up across orgs and then check Settings permission in the integration's org, so another org's id gets the
  org-permission 403, as it always has. `workflowIntegrationService.findById` is the one unscoped read, for Secrets'
  project chat settings, whose API answers another org's integration with a 403 instead of a 404; use `findInOrg`
  everywhere else.
- **No call to Slack or Microsoft inside a transaction.** A Teams token refresh issues the token first, then saves it in
  its own short transaction on the row as it is then (`microsoftTeamsToken` in `services/helpers/`), so it never
  reverts a rename or status change made meanwhile. Every write reads the row with `findByIdForUpdate` inside `run`.
- **Bot and access tokens go through `orgTokenCipher`, and the integration services' org check through
  `assertOrgSettingsPermission`** (`services/helpers/`), so the KMS key and the permission subject are chosen once.
- **The Teams bot is per process.** `WorkflowIntegrationsModule.start()` builds it from the instance credentials;
  `startBackgroundSync()` (production only) rebuilds it when another pod saved new credentials, and Instance Admin calls
  `microsoftTeamsIntegrationService.reinitializeBot` after saving them on this pod. The bot joining a team marks the
  tenant's pending integration installed.
- **Config comes in through the module**: `siteUrl`, `isCloud` and `authSecret` (the Slack OAuth state secret) from
  `domains.ts`. Nothing here calls `getConfig()`.
- **The routes take everything as deps** (`registerWorkflowIntegrationsRouter(server, deps)`), never from
  `server.services`: their services, and `auditLogRecorderService`, on which they record `req.actor` with the Audit
  Log domain's `EventType` after the service call returns.
- **`GET /slack/:id/alert-count` belongs to Alerting** (`registerAlertSlackIntegrationRouter` in its
  `ce/router/alerting-router.ts`, mounted under the same prefix in `api-routes.ts`): the count is Alerting's data, and it
  asks this domain only for the read check (`slackIntegrationService.assertCanRead`).

## Declared exceptions

- Foreign keys from other features' tables onto these tables stay: `project_slack_configs` and
  `project_microsoft_teams_configs` (Secret Manager) and `pam_folder_notification_configs` (PAM) cascade on delete,
  `alert_channels.workflowIntegrationId` is set null, and `workflow_integrations.orgId` cascades from `organizations`.
  Deleting an integration therefore removes those rows in its own transaction.

## Tests

`testing/build-workflow-integrations.ts` builds the real module over in-memory stores with `FakeSlackClient`,
`FakeMicrosoftTeamsClient`, `FakeMicrosoftTeamsBot`, `FakeKmsCore`, `FakeInstanceConfigService` and real org
permissions. `testing/workflow-integration-store-contract.ts` runs against both stores. Consumers use
`FakeChatDeliveryService`, `FakeWorkflowIntegrationService` and `FakeSlackIntegrationService`.
