# Telemetry Reporting domain

The scheduled reports to PostHog that read other domains. It sends through Telemetry Core
(`platform/telemetry-core/`), is built last in `domains.ts`, and no domain imports it (lint enforces it).

| Cron                          | Runs on                                 | Sends                                         |
| ----------------------------- | --------------------------------------- | --------------------------------------------- |
| `telemetry-instance-stats`    | production, except Infisical Cloud      | One event with everything the instance holds  |
| `telemetry-pki-org-usage`     | production                              | Each root org's PKI usage, as org properties  |
| `telemetry-pam-org-usage`     | production, Infisical Cloud only        | Each root org's PAM usage                     |
| `telemetry-gateway-org-usage` | production, Infisical Cloud only        | Each root org's gateway usage                 |

- **Each domain counts its own rows.** To add a count, add it to that domain's instance count service
  (`services/instance-count/`) and to `TTelemetryInstanceStatsEvent` in Telemetry Core's catalog. Never query another
  domain's tables here. A product that hasn't moved to the domains yet still has one: its store reads the legacy tables.
- **Instance counts read the primary** (`ReadFrom.Primary`). The org usage reports read the replica.
- **A dropped org is zeroed.** PostHog keeps a group's properties until they are overwritten, so PAM and gateway usage
  remember the orgs they reported (`ReportedOrgsCache`) and send zeros for one that is gone. The list never expires, is
  read from the primary, and is saved before sending as well as after.
- EE counters (User Federation, Audit Log Storage, Gateway, PAM, Agent Vault) are declared as types in
  `services/dependencies.ts`, because this is a CE domain.

`src/domains/telemetry-instance-stats.integration-test.ts` runs every domain's real counts on Postgres and pins the
whole payload.
