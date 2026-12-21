import { randomUUID } from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";

import { SlackSlashCommandReadiness, WorkflowIntegrationProvider, WorkflowIntegrationStatus } from "../../models/enums";
import {
  SLACK_CHANNEL_BOT_SCOPES,
  SLACK_COMMAND_BOT_SCOPES,
  SLACK_DIRECT_MESSAGE_BOT_SCOPES,
  SlackInstallation
} from "../../models/slack-installation";
import { buildWorkflowIntegrations, SITE_URL } from "../../testing/build-workflow-integrations";
import {
  microsoftTeamsIntegration,
  slackInstallation,
  slackIntegration
} from "../../testing/workflow-integration-fixture";

const SLACK = { clientId: "slack-client", clientSecret: "slack-secret" };

const settingsRule = (action: OrgPermissionActions) => ({ action, subject: OrgPermissionSubjects.Settings }) as const;

const build = (options: Parameters<typeof buildWorkflowIntegrations>[0] = { slack: SLACK }) =>
  buildWorkflowIntegrations(options);

type TH = Awaited<ReturnType<typeof build>>;

const seedSlackWithToken = async (h: TH, orgId: string, token: string, slug?: string) => {
  const encryptedBotAccessToken = await h.encryptForOrg(orgId, token);
  return h.seed(
    slackIntegration({
      orgId,
      slug,
      installation: SlackInstallation.restore({ ...slackInstallation().toJSON(), encryptedBotAccessToken })
    })
  );
};

const runCallback = async (h: TH) => {
  const outcome: { url?: string } = {};
  await h.module.slackIntegrationService.handleOAuthCallback({
    request: {} as never,
    response: {} as never,
    redirect: async (url) => {
      outcome.url = url;
    }
  });
  return outcome;
};

const settingsUrl = (orgId: string) => `${SITE_URL}/organizations/${orgId}/settings?selectedTab=workflow-integrations`;

describe("SlackIntegrationService.getInstallUrl", () => {
  test("should carry the slug, description and org in the metadata and redirect to the Slack OAuth route", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();

    // Action
    const url = new URL(
      await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts", description: "Alert channel" })
    );

    // Assert
    expect(JSON.parse(url.searchParams.get("metadata") as string)).toEqual({
      slug: "alerts",
      description: "Alert channel",
      orgId: actor.org.id
    });
    expect(url.searchParams.get("redirect_uri")).toBe(`${SITE_URL}/api/v1/workflow-integrations/slack/oauth_redirect`);
    expect(url.searchParams.get("client_id")).toBe(SLACK.clientId);
  });

  test("should refuse an actor who cannot create settings", async () => {
    // Setup
    const h = await build();
    const actor = await h.member(OrgMembershipRole.Member);

    // Action
    const result = h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should tell a self-hosted admin to set the Slack credentials when they are missing", async () => {
    // Setup
    const h = await build({ isCloud: false });
    const actor = await h.member();

    // Action
    const result = h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Invalid Slack configuration. Contact your instance admin to setup Slack integration in the Admin settings. Your configuration is missing Slack client ID and secret."
    );
  });

  test("should tell a cloud user to contact Infisical when the Slack credentials are missing", async () => {
    // Setup
    const h = await build({ isCloud: true });
    const actor = await h.member();

    // Action
    const result = h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    await expect(result).rejects.toThrow("Invalid Slack configuration. Please contact the Infisical team.");
  });
});

describe("SlackIntegrationService.handleOAuthCallback", () => {
  test("should create an installed integration in the metadata's org with the bot token encrypted for that org", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ slug: "alerts", description: "Alert channel", orgId }),
      teamId: "T-acme",
      botAccessToken: "xoxb-secret"
    };

    // Action
    const outcome = await runCallback(h);

    // Assert
    const [created] = await h.memory.workflowIntegrationStore.listByOrg(orgId);
    expect(outcome.url).toBe(settingsUrl(orgId));
    expect(created).toMatchObject({
      slug: "alerts",
      description: "Alert channel",
      status: WorkflowIntegrationStatus.Installed
    });
    expect(created.slackInstallation().teamId).toBe("T-acme");
    expect(await h.decryptForOrg(orgId, created.slackInstallation().encryptedBotAccessToken)).toBe("xoxb-secret");
  });

  test("should keep the id and slug and replace the token on a reinstall", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const existing = await seedSlackWithToken(h, orgId, "xoxb-old", "alerts");
    h.slackClient.nextInstall = { metadata: JSON.stringify({ id: existing.id, orgId }), botAccessToken: "xoxb-new" };

    // Action
    const outcome = await runCallback(h);

    // Assert
    const all = await h.memory.workflowIntegrationStore.listByOrg(orgId);
    expect(outcome.url).toBe(settingsUrl(orgId));
    expect(all.map((integration) => [integration.id, integration.slug])).toEqual([[existing.id, "alerts"]]);
    expect(await h.decryptForOrg(orgId, all[0].slackInstallation().encryptedBotAccessToken)).toBe("xoxb-new");
  });

  test("should store the scopes Slack granted the bot", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ slug: "alerts", orgId }),
      botScopes: [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES]
    };

    // Action
    await runCallback(h);

    // Assert
    const [created] = await h.memory.workflowIntegrationStore.listByOrg(orgId);
    expect(created.slackInstallation().canSendDirectMessages()).toBe(true);
  });

  test("should replace the bot scopes on a reinstall", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const existing = await h.seed(
      slackIntegration({ orgId, installation: slackInstallation({ botScopes: SLACK_CHANNEL_BOT_SCOPES }) })
    );
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ id: existing.id, orgId }),
      botScopes: [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES]
    };

    // Action
    await runCallback(h);

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(existing.id);
    expect(stored?.slackInstallation().canSendDirectMessages()).toBe(true);
  });

  test("should hand back the path the reinstall asked to return to", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const existing = await seedSlackWithToken(h, orgId, "xoxb-old");
    const returnTo = `/organizations/${orgId}/pam/approvals`;
    h.slackClient.nextInstall = { metadata: JSON.stringify({ id: existing.id, orgId, returnTo }) };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(`${SITE_URL}${returnTo}`);
  });

  test("should drop a return path outside the install's org", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const existing = await seedSlackWithToken(h, orgId, "xoxb-old");
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ id: existing.id, orgId, returnTo: `/organizations/${randomUUID()}/settings` })
    };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(settingsUrl(orgId));
  });

  test("should fail an enterprise install and store nothing", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    h.slackClient.nextInstall = { isEnterpriseInstall: true, metadata: JSON.stringify({ slug: "alerts", orgId }) };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(SITE_URL);
    expect(await h.memory.workflowIntegrationStore.listByOrg(orgId)).toEqual([]);
  });

  test("should fail a reinstall of another org's integration and leave it unchanged", async () => {
    // Setup
    const h = await build();
    const otherOrgId = randomUUID();
    const theirs = await seedSlackWithToken(h, otherOrgId, "xoxb-theirs");
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ id: theirs.id, orgId: randomUUID() }),
      botAccessToken: "xoxb-attacker"
    };

    // Action
    const outcome = await runCallback(h);

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(theirs.id);
    expect(outcome.url).toBe(SITE_URL);
    expect(stored?.toJSON()).toEqual(theirs.toJSON());
  });

  test("should fail a reinstall of a Microsoft Teams integration and leave it unchanged", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const teams = await h.seed(microsoftTeamsIntegration({ orgId }));
    h.slackClient.nextInstall = { metadata: JSON.stringify({ id: teams.id, orgId }) };

    // Action
    const outcome = await runCallback(h);

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(teams.id);
    expect(outcome.url).toBe(SITE_URL);
    expect(stored?.toJSON()).toEqual(teams.toJSON());
  });
});

describe("SlackIntegrationService workflow integrations per org cap", () => {
  const CAP_MESSAGE =
    "Your organization and its sub-organizations already have the maximum of 2 Slack and Microsoft Teams integrations. Delete integrations you no longer use before adding another.";

  // Slack in the org + Teams in a sub-org, cap of 2.
  const atCap = async () => {
    const h = await build();
    const actor = await h.member();
    const subOrgId = randomUUID();
    h.licenseService.setPlan(actor.org.id, { platformWorkflowIntegrationsPerOrgLimit: 2 });
    h.licenseService.setPlan(subOrgId, { platformWorkflowIntegrationsPerOrgLimit: 2 });
    h.memory.workflowIntegrationStore.placeOrg(subOrgId, actor.org.id);
    await h.seed(slackIntegration({ orgId: actor.org.id, slug: "existing" }));
    await h.seed(microsoftTeamsIntegration({ orgId: subOrgId, slug: "teams" }));
    return { h, actor, subOrgId };
  };

  test("should refuse an install URL past the cap counted across the org tree and both providers", async () => {
    // Setup
    const { h, actor } = await atCap();

    // Action
    const result = h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "ResourceLimitExceeded", message: CAP_MESSAGE });
  });

  test("should allow an install URL up to the cap", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    h.licenseService.setPlan(actor.org.id, { platformWorkflowIntegrationsPerOrgLimit: 2 });
    await h.seed(slackIntegration({ orgId: actor.org.id, slug: "existing" }));
    await h.seed(slackIntegration({ orgId: randomUUID(), slug: "elsewhere" }));

    // Action
    const url = await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    expect(url).toContain("metadata");
  });

  test("should keep an install Slack already completed when the cap filled during consent", async () => {
    // Setup
    const { h, subOrgId } = await atCap();
    h.slackClient.nextInstall = { metadata: JSON.stringify({ slug: "alerts", orgId: subOrgId }) };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(settingsUrl(subOrgId));
    expect((await h.memory.workflowIntegrationStore.listByOrg(subOrgId)).map(({ slug }) => slug).sort()).toEqual([
      "alerts",
      "teams"
    ]);
  });

  test("should not store an install past one over the cap, so install URLs minted under the cap can't pile up", async () => {
    // Setup
    const { h, subOrgId } = await atCap();
    h.slackClient.nextInstall = { metadata: JSON.stringify({ slug: "first", orgId: subOrgId }) };
    await runCallback(h);
    h.slackClient.nextInstall = { metadata: JSON.stringify({ slug: "second", orgId: subOrgId }) };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(SITE_URL);
    expect((await h.memory.workflowIntegrationStore.listByOrg(subOrgId)).map(({ slug }) => slug).sort()).toEqual([
      "first",
      "teams"
    ]);
  });

  test("should still reinstall an existing integration at the cap", async () => {
    // Setup
    const { h, actor } = await atCap();
    const [existing] = await h.memory.workflowIntegrationStore.listByOrg(actor.org.id);
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ id: existing.id, orgId: actor.org.id }),
      botAccessToken: "xoxb-new"
    };

    // Action
    const outcome = await runCallback(h);

    // Assert
    expect(outcome.url).toBe(settingsUrl(actor.org.id));
  });

  test("should skip the count when the plan has no cap", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const count = vi.spyOn(h.memory.workflowIntegrationStore, "countInOrgTreeOf");
    h.slackClient.nextInstall = { metadata: JSON.stringify({ slug: "alerts", orgId: actor.org.id }) };

    // Action
    await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });
    await runCallback(h);

    // Assert
    expect(count).not.toHaveBeenCalled();
    expect(await h.memory.workflowIntegrationStore.listByOrg(actor.org.id)).toHaveLength(1);
  });
});

describe("SlackIntegrationService.getReinstallUrl", () => {
  test("should carry the id and the integration's org in the metadata", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    const { url: reinstallUrl, integration: reinstalled } = await h.module.slackIntegrationService.getReinstallUrl({
      actor,
      id: integration.id
    });

    // Assert
    const url = new URL(reinstallUrl);
    expect(JSON.parse(url.searchParams.get("metadata") as string)).toEqual({ id: integration.id, orgId: actor.org.id });
    expect(reinstalled.slug).toBe(integration.slug);
  });

  test("should carry a return path in the integration's org", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));
    const returnTo = `/organizations/${actor.org.id}/pam/approvals?tab=slack`;

    // Action
    const url = new URL(
      (await h.module.slackIntegrationService.getReinstallUrl({ actor, id: integration.id, returnTo })).url
    );

    // Assert
    expect(JSON.parse(url.searchParams.get("metadata") as string)).toMatchObject({ returnTo });
  });

  test("should leave out a return path that is not in the integration's org", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    const urls = await Promise.all(
      ["https://evil.test/", "//evil.test/", `/organizations/${randomUUID()}/settings`].map((returnTo) =>
        h.module.slackIntegrationService
          .getReinstallUrl({ actor, id: integration.id, returnTo })
          .then((result) => result.url)
      )
    );

    // Assert
    for (const url of urls) {
      expect(JSON.parse(new URL(url).searchParams.get("metadata") as string)).not.toHaveProperty("returnTo");
    }
  });

  test("should refuse an actor who cannot create settings", async () => {
    // Setup
    const h = await build();
    const actor = await h.member(OrgMembershipRole.Member);
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    const result = h.module.slackIntegrationService.getReinstallUrl({ actor, id: integration.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("SlackIntegrationService install scopes", () => {
  test("should ask only for the channel scopes when the instance has no Slack signing secret", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });
    await h.module.slackIntegrationService.getReinstallUrl({ actor, id: integration.id });

    // Assert
    expect(h.slackClient.installUrls.map(({ scopes }) => scopes)).toEqual([
      SLACK_CHANNEL_BOT_SCOPES,
      SLACK_CHANNEL_BOT_SCOPES
    ]);
  });

  test("should also ask for the DM scopes once the instance has a Slack signing secret", async () => {
    // Setup
    const h = await build({ slack: { ...SLACK, signingSecret: "signing-secret" } });
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });
    await h.module.slackIntegrationService.getReinstallUrl({ actor, id: integration.id });

    // Assert
    const everyScope = [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES];
    expect(h.slackClient.installUrls.map(({ scopes }) => scopes)).toEqual([everyScope, everyScope]);
  });

  test("should also ask for the commands scope once the instance admin turns on the slash command", async () => {
    // Setup
    const h = await build({ slack: { ...SLACK, signingSecret: "signing-secret", commandsEnabled: true } });
    const actor = await h.member();

    // Action
    await h.module.slackIntegrationService.getInstallUrl({ actor, slug: "alerts" });

    // Assert
    expect(h.slackClient.installUrls.map(({ scopes }) => scopes)).toEqual([
      [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES, ...SLACK_COMMAND_BOT_SCOPES]
    ]);
  });
});

const COMMAND_SCOPES = [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES, ...SLACK_COMMAND_BOT_SCOPES];
const COMMANDS_READY = { slack: { ...SLACK, signingSecret: "signing-secret", commandsEnabled: true } };

describe("SlackIntegrationService slash commands", () => {
  test("should turn slash commands on and off for an install with the commands scope", async () => {
    // Setup
    const h = await build(COMMANDS_READY);
    const actor = await h.member();
    const integration = await h.seed(
      slackIntegration({ orgId: actor.org.id, installation: slackInstallation({ botScopes: COMMAND_SCOPES }) })
    );

    // Action
    const on = await h.module.slackIntegrationService.update({ actor, id: integration.id, slashCommandsEnabled: true });
    const storedOn = await h.memory.workflowIntegrationStore.findById(integration.id);
    const off = await h.module.slackIntegrationService.update({
      actor,
      id: integration.id,
      slashCommandsEnabled: false
    });

    // Assert
    expect(on.slackInstallation().slashCommandsEnabled).toBe(true);
    expect(storedOn?.slackInstallation().slashCommandsEnabled).toBe(true);
    expect(off.slackInstallation().slashCommandsEnabled).toBe(false);
  });

  test("should ask for a reconnect when the install predates the commands scope", async () => {
    // Setup
    const h = await build(COMMANDS_READY);
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));

    // Action
    const result = h.module.slackIntegrationService.update({ actor, id: integration.id, slashCommandsEnabled: true });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow("Reconnect");
  });

  test("should refuse slash commands until the instance admin turns them on", async () => {
    // Setup
    const h = await build({ slack: { ...SLACK, signingSecret: "signing-secret" } });
    const actor = await h.member();
    const integration = await h.seed(
      slackIntegration({ orgId: actor.org.id, installation: slackInstallation({ botScopes: COMMAND_SCOPES }) })
    );

    // Action
    const result = h.module.slackIntegrationService.update({ actor, id: integration.id, slashCommandsEnabled: true });

    // Assert
    await expect(result).rejects.toThrow("instance admin");
  });

  test("should let only one integration per Slack workspace answer slash commands, across orgs", async () => {
    // Setup
    const h = await build(COMMANDS_READY);
    const [actor, otherActor] = [await h.member(), await h.member()];
    const installation = () => slackInstallation({ teamId: "T-shared", botScopes: COMMAND_SCOPES });
    const mine = await h.seed(slackIntegration({ orgId: actor.org.id, installation: installation() }));
    const theirs = await h.seed(slackIntegration({ orgId: otherActor.org.id, installation: installation() }));
    await h.module.slackIntegrationService.update({ actor: otherActor, id: theirs.id, slashCommandsEnabled: true });

    // Action
    const result = h.module.slackIntegrationService.update({ actor, id: mine.id, slashCommandsEnabled: true });

    // Assert
    await expect(result).rejects.toThrow(StateConflictError);
    expect((await h.memory.workflowIntegrationStore.findById(mine.id))?.slackInstallation().slashCommandsEnabled).toBe(
      false
    );
  });

  test.each([
    ["the same workspace", "T1", true],
    ["another workspace", "T2", false]
  ])("should keep slash commands on across a reinstall into %s only", async (_, teamId, expected) => {
    // Setup
    const h = await build(COMMANDS_READY);
    const actor = await h.member();
    const integration = await h.seed(
      slackIntegration({
        orgId: actor.org.id,
        installation: slackInstallation({ teamId: "T1", botScopes: COMMAND_SCOPES })
      })
    );
    await h.module.slackIntegrationService.update({ actor, id: integration.id, slashCommandsEnabled: true });
    h.slackClient.nextInstall = {
      metadata: JSON.stringify({ id: integration.id, orgId: actor.org.id }),
      teamId,
      botScopes: COMMAND_SCOPES
    };

    // Action
    await runCallback(h);

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(integration.id);
    expect(stored?.slackInstallation().slashCommandsEnabled).toBe(expected);
  });

  test("should say what each integration needs before it can answer slash commands", async () => {
    // Setup
    const ready = await build(COMMANDS_READY);
    const notConfigured = await build({ slack: { ...SLACK, signingSecret: "signing-secret" } });
    const withScope = slackIntegration({
      orgId: randomUUID(),
      installation: slackInstallation({ botScopes: COMMAND_SCOPES })
    });
    const withoutScope = slackIntegration({ orgId: randomUUID() });

    // Action
    const readyMap = await ready.module.slackIntegrationService.slashCommandsReadiness([withScope, withoutScope]);
    const notConfiguredMap = await notConfigured.module.slackIntegrationService.slashCommandsReadiness([
      withScope,
      withoutScope
    ]);

    // Assert
    expect([
      readyMap.get(withScope.id),
      readyMap.get(withoutScope.id),
      notConfiguredMap.get(withScope.id),
      notConfiguredMap.get(withoutScope.id)
    ]).toEqual([
      SlackSlashCommandReadiness.Ready,
      SlackSlashCommandReadiness.NeedsReconnect,
      SlackSlashCommandReadiness.InstanceNotConfigured,
      SlackSlashCommandReadiness.InstanceNotConfigured
    ]);
  });
});

describe("SlackIntegrationService.list", () => {
  test("should return only this org's Slack integrations", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const mine = await h.seed(slackIntegration({ orgId: actor.org.id }));
    await h.seed(microsoftTeamsIntegration({ orgId: actor.org.id }));
    await h.seed(slackIntegration({ orgId: randomUUID() }));

    // Action
    const result = await h.module.slackIntegrationService.list({ actor });

    // Assert
    expect(result.map((integration) => integration.id)).toEqual([mine.id]);
    expect(result[0].provider).toBe(WorkflowIntegrationProvider.Slack);
  });

  test("should refuse an actor who cannot create settings", async () => {
    // Setup
    const h = await build();
    const actor = await h.member(OrgMembershipRole.Member);

    // Action
    const result = h.module.slackIntegrationService.list({ actor });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("SlackIntegrationService.getById / assertCanRead / listChannels / update / delete", () => {
  const unknownIdCases = [
    ["getById", "Slack integration not found."],
    ["assertCanRead", undefined],
    ["listChannels", undefined],
    ["update", undefined],
    ["delete", undefined]
  ] as const;

  test.each(unknownIdCases)("should report %s of an unknown id as not found", async (method, message) => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const id = randomUUID();

    // Action
    const result = h.module.slackIntegrationService[method]({ actor, id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(message ?? `Slack integration with ID ${id} not found`);
  });

  test.each(unknownIdCases)("should report %s of a Microsoft Teams id as not found", async (method, message) => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const teams = await h.seed(microsoftTeamsIntegration({ orgId: actor.org.id }));

    // Action
    const result = h.module.slackIntegrationService[method]({ actor, id: teams.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(message ?? `Slack integration with ID ${teams.id} not found`);
  });

  test.each(unknownIdCases)("should refuse %s of another org's integration", async (method) => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const theirs = await seedSlackWithToken(h, randomUUID(), "xoxb-theirs");

    // Action
    const result = h.module.slackIntegrationService[method]({ actor, id: theirs.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await h.memory.workflowIntegrationStore.findById(theirs.id))?.toJSON()).toEqual(theirs.toJSON());
  });

  test.each([
    ["getById", OrgPermissionActions.Read],
    ["assertCanRead", OrgPermissionActions.Read],
    ["listChannels", OrgPermissionActions.Read],
    ["update", OrgPermissionActions.Edit],
    ["delete", OrgPermissionActions.Delete]
  ] as const)("should require %s to hold only the %s action on settings", async (method, action) => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlackWithToken(h, orgId, "xoxb-1");
    const allowed = await h.memberWithRules([settingsRule(action)], orgId);
    const denied = await h.memberWithRules([], orgId);

    // Action
    const refused = h.module.slackIntegrationService[method]({ actor: denied, id: integration.id });
    const accepted = h.module.slackIntegrationService[method]({ actor: allowed, id: integration.id });

    // Assert
    await expect(refused).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(accepted).resolves.toBeDefined();
  });

  test("should refuse update and delete to a member who can only read and change nothing", async () => {
    // Setup
    const h = await build();
    const actor = await h.member(OrgMembershipRole.Member);
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id, slug: "alerts" }));

    // Action
    const update = h.module.slackIntegrationService.update({ actor, id: integration.id, slug: "renamed" });
    const remove = h.module.slackIntegrationService.delete({ actor, id: integration.id });

    // Assert
    await expect(update).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(remove).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await h.memory.workflowIntegrationStore.findById(integration.id))?.toJSON()).toEqual(integration.toJSON());
  });
});

describe("SlackIntegrationService.listChannels", () => {
  test("should return the channels the fake holds for the decrypted bot token", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await seedSlackWithToken(h, actor.org.id, "xoxb-mine");
    const channels = [{ id: "C1", name: "alerts", isArchived: false }];
    h.slackClient.setChannels("xoxb-mine", channels);
    h.slackClient.setChannels("xoxb-other", [{ id: "C2", name: "other", isArchived: false }]);

    // Action
    const result = await h.module.slackIntegrationService.listChannels({ actor, id: integration.id });

    // Assert
    expect(result).toEqual(channels);
  });
});

describe("SlackIntegrationService.update", () => {
  test("should rename the integration and keep the fields left undefined", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id, slug: "alerts", description: "old" }));

    // Action
    const result = await h.module.slackIntegrationService.update({ actor, id: integration.id, slug: "ops" });

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(integration.id);
    expect([result.slug, result.description]).toEqual(["ops", "old"]);
    expect([stored?.slug, stored?.description]).toEqual(["ops", "old"]);
  });
});

describe("SlackIntegrationService.delete", () => {
  test("should remove the integration and return it as it was", async () => {
    // Setup
    const h = await build();
    const actor = await h.member();
    const integration = await h.seed(slackIntegration({ orgId: actor.org.id }));
    const before = integration.toJSON();

    // Action
    const result = await h.module.slackIntegrationService.delete({ actor, id: integration.id });

    // Assert
    expect(result.toJSON()).toEqual(before);
    expect(await h.memory.workflowIntegrationStore.findById(integration.id)).toBeNull();
  });
});
