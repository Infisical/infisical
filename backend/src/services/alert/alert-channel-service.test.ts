import { Knex } from "knex";

import { OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { alertChannelServiceFactory, TAlertChannelServiceFactoryDep } from "./alert-channel-service";
import { AlertChannelType } from "./alert-channel-types";
import { AlertPrincipalType } from "./alert-types";

// Identity cipher: encryptedConfig is just JSON bytes of the config.
const encryptor = ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText });
const decryptor = ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob;
const cipher = { encryptor, decryptor } as never;
const encConfig = (config: unknown) => Buffer.from(JSON.stringify(config));
const tx = {} as Knex;
const CREATOR = { createdByActorId: "11111111-1111-1111-1111-111111111111", createdByActorType: "user" };
const RECIPIENT_SCOPE = { projectId: null, allowEmailAddresses: true };
const CHANNEL_INPUT = { ...CREATOR, recipientScope: RECIPIENT_SCOPE };
const ACTOR = {
  principal: { type: ActorType.USER, id: CREATOR.createdByActorId, authMethod: AuthMethod.EMAIL },
  org: { id: "org-1" }
} as never;

type TRow = {
  id: string;
  name: string;
  channelType: AlertChannelType;
  encryptedConfig: Buffer;
  enabled: boolean;
  orgId: string;
  projectId: string | null;
  createdByActorId: string | null;
  createdByActorType: string;
  createdAt: Date;
  updatedAt: Date;
};

const SLACK_INTEGRATION_A = "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e";
const SLACK_INTEGRATION_B = "1c8b8e4f-2d2d-4d4d-8e8e-3f3f3f3f3f3f";
const SLACK_CHANNELS = [{ id: "C0123ABCD", name: "payments" }];

const buildService = (opts?: {
  seed?: TRow[];
  projectUserIds?: string[];
  slackIntegrations?: Array<{ id: string; orgId: string }>;
  canReadSettings?: boolean;
  deniedOrgSubjects?: string[];
  seedRecipients?: Array<{ channelId: string; principalType: string; principalId: string }>;
}) => {
  const slackLookups: string[] = [];
  const scopeCheckTxs: unknown[] = [];
  const store = new Map<string, TRow>();
  (opts?.seed ?? []).forEach((r) => store.set(r.id, r));
  const recipients = new Map<string, Array<{ channelId: string; principalType: string; principalId: string }>>();
  (opts?.seedRecipients ?? []).forEach((r) => recipients.set(r.channelId, [...(recipients.get(r.channelId) ?? []), r]));
  let counter = 0;

  const service = alertChannelServiceFactory({
    alertChannelDAL: {
      create: async (data: Record<string, unknown>) => {
        counter += 1;
        const row = {
          id: `ch-${counter}`,
          enabled: true,
          projectId: null,
          ...CREATOR,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data
        } as TRow;
        store.set(row.id, row);
        return row;
      },
      updateById: async (id: string, data: Record<string, unknown>) => {
        store.set(id, { ...(store.get(id) as TRow), ...data, updatedAt: new Date() });
        return store.get(id);
      },
      deleteById: async (id: string) => {
        store.delete(id);
        return { id };
      }
    },
    alertChannelRecipientDAL: {
      insertMany: async (data: Array<{ channelId: string; principalType: string; principalId: string }>) => {
        data.forEach((r) => recipients.set(r.channelId, [...(recipients.get(r.channelId) ?? []), r]));
        return data;
      },
      findByChannelIds: async (ids: string[]) => ids.flatMap((id) => recipients.get(id) ?? []),
      primaryNode: () => ({}),
      deleteByChannelId: async (channelId: string) => {
        recipients.delete(channelId);
        return 0;
      }
    },
    orgDAL: {
      findMembership: async (filter: { $in?: { actorUserId?: string[] } }) =>
        (filter.$in?.actorUserId ?? []).map((actorUserId) => ({ actorUserId }))
    },
    projectDAL: {
      findEffectiveProjectSubjectsMembership: async ({
        userIds,
        groupIds,
        tx: scopeTx
      }: {
        userIds: string[];
        groupIds: string[];
        tx?: unknown;
      }) => {
        scopeCheckTxs.push(scopeTx);
        return {
          effectiveUserIds: opts?.projectUserIds ? userIds.filter((id) => opts.projectUserIds!.includes(id)) : userIds,
          effectiveGroupIds: groupIds
        };
      }
    },
    groupDAL: { find: async (filter: { $in?: { id?: string[] } }) => (filter.$in?.id ?? []).map((id) => ({ id })) },
    emailDomainDAL: { find: async () => [{ domain: "verified-example.com" }] },
    slackIntegrationDAL: {
      findByIdWithWorkflowIntegrationDetails: async (id: string) => {
        slackLookups.push(id);
        const found = (opts?.slackIntegrations ?? []).find((integration) => integration.id === id);
        return found ? { ...found, integration: "slack" } : undefined;
      }
    },
    orgPermissionService: {
      getOrgPermission: async () => {
        const cannot = (check: { subject: string }) =>
          opts?.deniedOrgSubjects ? opts.deniedOrgSubjects.includes(check.subject) : opts?.canReadSettings === false;
        return {
          cannot,
          assert: (check: { action: string; subject: string }) => {
            if (cannot(check)) throw new Error(`You are not allowed to ${check.action} on ${check.subject}`);
          }
        };
      }
    }
  } as unknown as TAlertChannelServiceFactoryDep);

  return { service, store, recipients, scopeCheckTxs, slackLookups };
};

type TService = ReturnType<typeof buildService>["service"];

// Prepares then applies in one transaction, the way the alert service writes a channel.
const createChannel = async (
  service: TService,
  input: Omit<Parameters<TService["prepareChannelCreate"]>[0], "actor">,
  enc: Parameters<TService["prepareChannelCreate"]>[1],
  trx: Knex
) => service.applyChannelCreate(await service.prepareChannelCreate({ actor: ACTOR, ...input }, enc, trx), trx);

const updateChannel = async (
  service: TService,
  input: Omit<Parameters<TService["prepareChannelUpdate"]>[0], "actor">,
  channel: Parameters<TService["prepareChannelUpdate"]>[1],
  channelCipher: Parameters<TService["prepareChannelUpdate"]>[2],
  trx: Knex
) =>
  service.applyChannelUpdate(
    await service.prepareChannelUpdate({ actor: ACTOR, ...input }, channel, channelCipher, trx),
    trx
  );

const seedRow = (
  over: Partial<TRow> & { id: string; channelType: AlertChannelType; encryptedConfig: Buffer }
): TRow => ({
  name: over.id,
  enabled: true,
  orgId: "org-1",
  projectId: null,
  ...CHANNEL_INPUT,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over
});

describe("alert channel service", () => {
  test("creates a webhook channel, stores config, and redacts secrets in the detail view", async () => {
    const { service } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Ops webhook",
        channelType: AlertChannelType.WEBHOOK,
        config: { url: "https://example.com/hook", signingSecret: "s3cr3t" },
        orgId: "org-1",
        ...CHANNEL_INPUT
      },
      encryptor as never,
      tx
    );

    const [detail] = await service.getDetailsForChannels([channel], { decryptor: decryptor as never });
    expect(detail.name).toBe("Ops webhook");
    // Secret is redacted on the way out.
    expect(detail.config).toEqual({
      url: "https://example.com/hook",
      hasSigningSecret: true,
      hasAuthCredentials: false,
      hasBasicPassword: false,
      hasAuthHeaderValue: false
    });
    expect(detail.recipients).toEqual([]);
  });

  describe("webhook authentication on update", () => {
    const seedBearer = () =>
      seedRow({
        id: "ch-1",
        channelType: AlertChannelType.WEBHOOK,
        encryptedConfig: encConfig({ url: "https://example.com/hook", authType: "bearer", authCredentials: "abc" })
      });

    const update = async (config: Record<string, unknown>) => {
      const { service, store } = buildService();
      await updateChannel(
        service,
        { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", config },
        seedBearer() as never,
        cipher,
        tx
      );
      return JSON.parse(store.get("ch-1")!.encryptedConfig.toString()) as Record<string, unknown>;
    };

    test("keeps the saved credentials when the update leaves them out", async () => {
      expect(await update({ url: "https://example.com/hook", authType: "bearer" })).toEqual({
        url: "https://example.com/hook",
        authType: "bearer",
        authCredentials: "abc"
      });
    });

    test("drops the old type's secret when the authentication type changes", async () => {
      expect(
        await update({ url: "https://example.com/hook", authType: "basic", basicUsername: "ops", basicPassword: "pw" })
      ).toEqual({ url: "https://example.com/hook", authType: "basic", basicUsername: "ops", basicPassword: "pw" });
    });

    test("removes authentication when the update has no type", async () => {
      expect(await update({ url: "https://example.com/hook" })).toEqual({ url: "https://example.com/hook" });
    });
  });

  test("stores webhook header names trimmed", async () => {
    const { service, store } = buildService();
    const created = await createChannel(
      service,
      {
        name: "Ops webhook",
        channelType: AlertChannelType.WEBHOOK,
        config: { url: "https://example.com/hook", headers: [{ key: " X-Env ", value: "prod" }] },
        orgId: "org-1",
        ...CHANNEL_INPUT
      },
      encryptor as never,
      tx
    );

    const stored = JSON.parse(store.get(created.id)!.encryptedConfig.toString()) as Record<string, unknown>;
    expect(stored.headers).toEqual([{ key: "X-Env", value: "prod" }]);
  });

  test("requires recipients for a directed (email) channel and rejects them for others", async () => {
    const { service } = buildService();
    await expect(
      createChannel(
        service,
        { name: "Team email", channelType: AlertChannelType.EMAIL, config: {}, orgId: "org-1", ...CHANNEL_INPUT },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("require at least one recipient");

    await expect(
      createChannel(
        service,
        {
          name: "Ops webhook",
          channelType: AlertChannelType.WEBHOOK,
          config: { url: "https://example.com/hook" },
          recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }],
          orgId: "org-1",
          ...CHANNEL_INPUT
        },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("do not take recipients");
  });

  test("creates a directed email channel with recipients", async () => {
    const { service, recipients } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Team email",
        channelType: AlertChannelType.EMAIL,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }],
        orgId: "org-1",
        ...CHANNEL_INPUT
      },
      encryptor as never,
      tx
    );
    const [detail] = await service.getDetailsForChannels([channel], { decryptor: decryptor as never });
    expect(detail.channelType).toBe(AlertChannelType.EMAIL);
    expect(detail.recipients).toEqual([{ principalType: "user", principalId: "user-1" }]);
    expect(recipients.get(channel.id)).toHaveLength(1);
  });

  test("stores one email to all recipients, keeps it when an update leaves config out, and clears it with an empty config", async () => {
    const { service, store } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Team email",
        channelType: AlertChannelType.EMAIL,
        config: { sendOneEmailToAllRecipients: true },
        recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }],
        orgId: "org-1",
        ...CHANNEL_INPUT
      },
      encryptor as never,
      tx
    );
    const storedConfig = () => JSON.parse(store.get(channel.id)!.encryptedConfig.toString()) as Record<string, unknown>;
    const [detail] = await service.getDetailsForChannels([channel], { decryptor: decryptor as never });
    expect(detail.config).toEqual({ sendOneEmailToAllRecipients: true });

    await updateChannel(
      service,
      { recipientScope: RECIPIENT_SCOPE, channelId: channel.id, name: "Renamed" },
      store.get(channel.id) as never,
      cipher,
      tx
    );
    expect(storedConfig()).toEqual({ sendOneEmailToAllRecipients: true });

    await updateChannel(
      service,
      { recipientScope: RECIPIENT_SCOPE, channelId: channel.id, config: {} },
      store.get(channel.id) as never,
      cipher,
      tx
    );
    expect(storedConfig()).toEqual({});
  });

  test("rejects duplicate recipients instead of dropping them", async () => {
    const { service } = buildService();
    await expect(
      createChannel(
        service,
        {
          name: "Team email",
          channelType: AlertChannelType.EMAIL,
          config: {},
          recipients: [
            { principalType: AlertPrincipalType.EMAIL, principalId: "Ops@Verified-Example.com" },
            { principalType: AlertPrincipalType.EMAIL, principalId: "ops@verified-example.com" }
          ],
          orgId: "org-1",
          ...CHANNEL_INPUT
        },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("Duplicate recipients: ops@verified-example.com");
    await expect(
      service.validateRecipients("org-1", RECIPIENT_SCOPE, [
        { principalType: AlertPrincipalType.USER, principalId: "user-1" },
        { principalType: AlertPrincipalType.USER, principalId: "user-1" }
      ])
    ).rejects.toThrow("Duplicate recipients: user-1");
  });

  test("stores email recipients exactly as sent", async () => {
    const { service, recipients } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Team email",
        channelType: AlertChannelType.EMAIL,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.EMAIL, principalId: "Ops@Verified-Example.com" }],
        orgId: "org-1",
        ...CHANNEL_INPUT
      },
      encryptor as never,
      tx
    );
    expect(recipients.get(channel.id)).toEqual([
      { channelId: channel.id, principalType: "email", principalId: "Ops@Verified-Example.com" }
    ]);
  });

  test("rejects email address recipients for alert types that don't accept them", async () => {
    const { service } = buildService();
    await expect(
      service.validateRecipients("org-1", { projectId: null, allowEmailAddresses: false }, [
        { principalType: AlertPrincipalType.EMAIL, principalId: "ops@verified-example.com" }
      ])
    ).rejects.toThrow("doesn't accept email address recipients");
  });

  test("rejects project admins for alert types that don't accept them", async () => {
    const { service } = buildService();
    await expect(
      service.validateRecipients("org-1", { projectId: "proj-1", allowEmailAddresses: false }, [
        { principalType: AlertPrincipalType.PROJECT_ADMINS, principalId: "proj-1" }
      ])
    ).rejects.toThrow("doesn't accept project admins");
  });

  test("rejects an email recipient on an unverified domain", async () => {
    const { service } = buildService();
    await expect(
      createChannel(
        service,
        {
          name: "Team email",
          channelType: AlertChannelType.EMAIL,
          config: {},
          orgId: "org-1",
          ...CHANNEL_INPUT,
          recipients: [{ principalType: AlertPrincipalType.EMAIL, principalId: "outsider@unverified.io" }]
        },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("Not on a verified domain: outsider@unverified.io");
  });

  test("validates standalone email recipients against the verified domains", async () => {
    const { service } = buildService();
    await expect(
      service.validateRecipients("org-1", RECIPIENT_SCOPE, [
        { principalType: AlertPrincipalType.EMAIL, principalId: "stranger@unverified.io" }
      ])
    ).rejects.toThrow("Not on a verified domain: stranger@unverified.io");
    await expect(
      service.validateRecipients("org-1", RECIPIENT_SCOPE, [
        { principalType: AlertPrincipalType.EMAIL, principalId: "ops@verified-example.com" }
      ])
    ).resolves.toBeUndefined();
  });

  test("keeps an omitted secret on update", async () => {
    const { service, store } = buildService({
      seed: [
        seedRow({
          id: "ch-1",
          channelType: AlertChannelType.WEBHOOK,
          encryptedConfig: encConfig({ url: "https://example.com/hook", signingSecret: "s3cr3t" })
        })
      ]
    });

    // Config sent without signingSecret -> keep the existing one.
    await updateChannel(
      service,
      { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", config: { url: "https://example.com/hook" } },
      store.get("ch-1") as never,
      cipher,
      tx
    );

    const stored = JSON.parse(store.get("ch-1")!.encryptedConfig.toString()) as Record<string, unknown>;
    expect(stored).toEqual({ url: "https://example.com/hook", signingSecret: "s3cr3t" });
  });

  test("rejects changing the channel type of an existing channel", async () => {
    const { service } = buildService();
    const channel = seedRow({
      id: "ch-1",
      channelType: AlertChannelType.WEBHOOK,
      encryptedConfig: encConfig({ url: "https://example.com/hook" })
    });

    await expect(
      updateChannel(
        service,
        { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", channelType: AlertChannelType.SLACK },
        channel as never,
        cipher,
        tx
      )
    ).rejects.toThrow("type cannot be changed");
  });

  test("clears an optional secret when explicitly emptied on update", async () => {
    const { service, store } = buildService();
    const channel = seedRow({
      id: "ch-1",
      channelType: AlertChannelType.WEBHOOK,
      encryptedConfig: encConfig({ url: "https://example.com/hook", signingSecret: "s3cr3t" })
    });

    await updateChannel(
      service,
      {
        recipientScope: RECIPIENT_SCOPE,
        channelId: "ch-1",
        config: { url: "https://example.com/hook", signingSecret: "" }
      },
      channel as never,
      cipher,
      tx
    );

    // It is actually gone from the stored ciphertext, not just hidden.
    const stored = JSON.parse(store.get("ch-1")!.encryptedConfig.toString()) as Record<string, unknown>;
    expect(stored).toEqual({ url: "https://example.com/hook" });
  });

  test("sets a new secret when a value is provided on update", async () => {
    const { service, store } = buildService();
    const channel = seedRow({
      id: "ch-1",
      channelType: AlertChannelType.WEBHOOK,
      encryptedConfig: encConfig({ url: "https://example.com/hook", signingSecret: "old" })
    });

    await updateChannel(
      service,
      {
        recipientScope: RECIPIENT_SCOPE,
        channelId: "ch-1",
        config: { url: "https://example.com/hook", signingSecret: "new" }
      },
      channel as never,
      cipher,
      tx
    );
    const stored = JSON.parse(store.get("ch-1")!.encryptedConfig.toString()) as Record<string, unknown>;
    expect(stored.signingSecret).toBe("new");
  });

  test("rejects clearing a required secret (Slack webhook URL)", async () => {
    const { service } = buildService();
    const channel = seedRow({
      id: "ch-1",
      channelType: AlertChannelType.SLACK,
      encryptedConfig: encConfig({ webhookUrl: "https://hooks.slack.com/services/T/B/xxx" })
    });

    await expect(
      updateChannel(
        service,
        { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", config: { webhookUrl: "" } },
        channel as never,
        cipher,
        tx
      )
    ).rejects.toThrow(/Invalid slack channel config/);
  });

  test("accepts all project members on a channel in the same project", async () => {
    const { service, recipients } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Email",
        channelType: AlertChannelType.EMAIL,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.PROJECT_MEMBERS, principalId: "proj-1" }],
        orgId: "org-1",
        projectId: "proj-1",
        recipientScope: { projectId: "proj-1", allowEmailAddresses: false },
        ...CREATOR
      },
      encryptor as never,
      tx
    );
    expect(recipients.get(channel.id)).toEqual([
      { channelId: channel.id, principalType: "project-members", principalId: "proj-1" }
    ]);
  });

  test("rejects all project members on an org-scoped channel", async () => {
    const { service } = buildService();
    await expect(
      createChannel(
        service,
        {
          name: "Email",
          channelType: AlertChannelType.EMAIL,
          config: {},
          recipients: [{ principalType: AlertPrincipalType.PROJECT_MEMBERS, principalId: "proj-1" }],
          orgId: "org-1",
          recipientScope: { projectId: null, allowEmailAddresses: false },
          ...CREATOR
        },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("All project members can only be notified by a project alert");
  });

  test("rejects all project members that names another project", async () => {
    const { service } = buildService();
    await expect(
      createChannel(
        service,
        {
          name: "Email",
          channelType: AlertChannelType.EMAIL,
          config: {},
          recipients: [{ principalType: AlertPrincipalType.PROJECT_MEMBERS, principalId: "other-project" }],
          orgId: "org-1",
          projectId: "proj-1",
          recipientScope: { projectId: "proj-1", allowEmailAddresses: false },
          ...CREATOR
        },
        encryptor as never,
        tx
      )
    ).rejects.toThrow("All project members must refer to the alert's own project");
  });

  test("checks recipient scope inside the caller's transaction", async () => {
    const { service, scopeCheckTxs } = buildService();
    await createChannel(
      service,
      {
        name: "Email",
        channelType: AlertChannelType.EMAIL,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }],
        orgId: "org-1",
        projectId: "proj-1",
        recipientScope: { projectId: "proj-1", allowEmailAddresses: false },
        ...CREATOR
      },
      encryptor as never,
      tx
    );
    expect(scopeCheckTxs).toEqual([tx]);
  });

  test("accepts a platform creator with no actor id", async () => {
    const { service, store } = buildService();
    const channel = await createChannel(
      service,
      {
        name: "Email",
        channelType: AlertChannelType.EMAIL,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }],
        orgId: "org-1",
        recipientScope: { projectId: null, allowEmailAddresses: false },
        createdByActorId: null,
        createdByActorType: "platform"
      },
      encryptor as never,
      tx
    );
    expect(store.get(channel.id)).toMatchObject({ createdByActorId: null, createdByActorType: "platform" });
  });

  test("filterRecipientsInScope drops users who left the project and keeps the rest", async () => {
    const { service } = buildService({ projectUserIds: ["user-1"] });
    const kept = await service.filterRecipientsInScope(
      { orgId: "org-1", projectId: "proj-1" },
      [
        { principalType: AlertPrincipalType.USER, principalId: "user-1" },
        { principalType: AlertPrincipalType.USER, principalId: "user-gone" },
        { principalType: AlertPrincipalType.PROJECT_MEMBERS, principalId: "proj-1" },
        { principalType: AlertPrincipalType.PROJECT_MEMBERS, principalId: "other-project" }
      ],
      tx
    );
    expect(kept).toEqual([
      { principalType: "user", principalId: "user-1" },
      { principalType: "project-members", principalId: "proj-1" }
    ]);
  });

  describe("one email to all recipients", () => {
    const GROUPED = { sendOneEmailToAllRecipients: true };
    const GROUP = { principalType: AlertPrincipalType.GROUP, principalId: "group-1" };
    const USER = { principalType: AlertPrincipalType.USER, principalId: "user-1" };
    const ADDRESS = { principalType: AlertPrincipalType.EMAIL, principalId: "ops@verified-example.com" };
    const createEmail = (service: TService, config: Record<string, unknown>, recipients: unknown[]) =>
      createChannel(
        service,
        {
          name: "Email",
          channelType: AlertChannelType.EMAIL,
          config,
          orgId: "org-1",
          recipients: recipients as never,
          ...CHANNEL_INPUT
        },
        encryptor as never,
        tx
      );
    const seededEmail = (config: Record<string, unknown>, deniedOrgSubjects: string[]) =>
      buildService({
        deniedOrgSubjects,
        seed: [seedRow({ id: "ch-1", channelType: AlertChannelType.EMAIL, encryptedConfig: encConfig(config) })],
        seedRecipients: [{ channelId: "ch-1", ...USER }]
      });

    test("refuses a grouped channel with a group when the caller can't read organization groups", async () => {
      const { service } = buildService({ deniedOrgSubjects: [OrgPermissionSubjects.Groups] });
      await expect(createEmail(service, GROUPED, [USER, GROUP])).rejects.toThrow("You are not allowed to read on");
    });

    test("allows the same recipients when each gets a separate email, or a grouped channel of plain addresses", async () => {
      const { service } = buildService({
        deniedOrgSubjects: [OrgPermissionSubjects.Groups, OrgPermissionSubjects.Member]
      });
      await expect(createEmail(service, {}, [USER, GROUP])).resolves.toBeDefined();
      await expect(createEmail(service, GROUPED, [ADDRESS])).resolves.toBeDefined();
    });

    test("refuses adding a group to a channel that is already grouped", async () => {
      const { service, store } = seededEmail(GROUPED, [OrgPermissionSubjects.Groups]);
      await expect(
        updateChannel(
          service,
          { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", recipients: [USER, GROUP] },
          store.get("ch-1") as never,
          cipher,
          tx
        )
      ).rejects.toThrow("You are not allowed to read on");
    });

    test("refuses adding a plain address to a grouped channel that lists a group", async () => {
      const { service, store } = buildService({
        deniedOrgSubjects: [OrgPermissionSubjects.Groups],
        seed: [seedRow({ id: "ch-1", channelType: AlertChannelType.EMAIL, encryptedConfig: encConfig(GROUPED) })],
        seedRecipients: [{ channelId: "ch-1", ...GROUP }]
      });
      await expect(
        updateChannel(
          service,
          { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", recipients: [GROUP, ADDRESS] },
          store.get("ch-1") as never,
          cipher,
          tx
        )
      ).rejects.toThrow("You are not allowed to read on");
    });

    test("saves a grouped channel whose recipients did not change", async () => {
      const { service, store } = seededEmail(GROUPED, [OrgPermissionSubjects.Groups, OrgPermissionSubjects.Member]);
      await updateChannel(
        service,
        { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", name: "Renamed", recipients: [USER] },
        store.get("ch-1") as never,
        cipher,
        tx
      );
      expect(store.get("ch-1")!.name).toBe("Renamed");
    });

    test("refuses turning grouping on over existing member recipients", async () => {
      const { service, store } = seededEmail({}, [OrgPermissionSubjects.Member]);
      await expect(
        updateChannel(
          service,
          { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", config: GROUPED },
          store.get("ch-1") as never,
          cipher,
          tx
        )
      ).rejects.toThrow("You are not allowed to read on");
    });
  });

  describe("Slack app channels", () => {
    test("stores the integration id on the channel row", async () => {
      const { service, store } = buildService({ slackIntegrations: [{ id: SLACK_INTEGRATION_A, orgId: "org-1" }] });
      const channel = await createChannel(
        service,
        {
          name: "Slack",
          channelType: AlertChannelType.SLACK_APP,
          config: { workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS },
          orgId: "org-1",
          ...CHANNEL_INPUT
        },
        encryptor as never,
        tx
      );
      expect((store.get(channel.id) as TRow & { workflowIntegrationId?: string }).workflowIntegrationId).toBe(
        SLACK_INTEGRATION_A
      );
    });

    test("rejects an integration from another org", async () => {
      const { service } = buildService({ slackIntegrations: [{ id: SLACK_INTEGRATION_A, orgId: "org-2" }] });
      await expect(
        createChannel(
          service,
          {
            name: "Slack",
            channelType: AlertChannelType.SLACK_APP,
            config: { workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS },
            orgId: "org-1",
            ...CHANNEL_INPUT
          },
          encryptor as never,
          tx
        )
      ).rejects.toThrow("not found in this organization");
    });

    test("saves an unrelated edit when the stored integration was deleted", async () => {
      const { service, store, slackLookups } = buildService({
        seed: [
          seedRow({
            id: "ch-1",
            channelType: AlertChannelType.SLACK_APP,
            encryptedConfig: encConfig({ workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS })
          })
        ]
      });

      await updateChannel(
        service,
        {
          recipientScope: RECIPIENT_SCOPE,
          channelId: "ch-1",
          name: "Renamed",
          config: { workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS }
        },
        store.get("ch-1") as never,
        cipher,
        tx
      );

      expect(store.get("ch-1")!.name).toBe("Renamed");
      expect(slackLookups).toEqual([]);
      expect("workflowIntegrationId" in store.get("ch-1")!).toBe(false);
    });

    test("checks and stores a changed integration", async () => {
      const { service, store, slackLookups } = buildService({
        slackIntegrations: [{ id: SLACK_INTEGRATION_B, orgId: "org-1" }],
        seed: [
          seedRow({
            id: "ch-1",
            channelType: AlertChannelType.SLACK_APP,
            encryptedConfig: encConfig({ workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS })
          })
        ]
      });

      await updateChannel(
        service,
        {
          recipientScope: RECIPIENT_SCOPE,
          channelId: "ch-1",
          config: { workflowIntegrationId: SLACK_INTEGRATION_B, channels: SLACK_CHANNELS }
        },
        store.get("ch-1") as never,
        cipher,
        tx
      );

      expect(slackLookups).toEqual([SLACK_INTEGRATION_B]);
      expect((store.get("ch-1") as TRow & { workflowIntegrationId?: string }).workflowIntegrationId).toBe(
        SLACK_INTEGRATION_B
      );
    });

    test("needs permission to read org settings to post through a Slack integration", async () => {
      const { service } = buildService({
        slackIntegrations: [{ id: SLACK_INTEGRATION_A, orgId: "org-1" }],
        canReadSettings: false
      });
      await expect(
        createChannel(
          service,
          {
            name: "Slack",
            channelType: AlertChannelType.SLACK_APP,
            config: { workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS },
            orgId: "org-1",
            ...CHANNEL_INPUT
          },
          encryptor as never,
          tx
        )
      ).rejects.toThrow("needs permission to read organization settings");
    });

    test("lets a user without that permission rename the channel but not change its Slack channels", async () => {
      const seeded = () =>
        seedRow({
          id: "ch-1",
          channelType: AlertChannelType.SLACK_APP,
          encryptedConfig: encConfig({ workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS })
        });
      const { service, store } = buildService({ seed: [seeded()], canReadSettings: false });
      const update = (config: Record<string, unknown>) =>
        updateChannel(
          service,
          { recipientScope: RECIPIENT_SCOPE, channelId: "ch-1", name: "Renamed", config },
          store.get("ch-1") as never,
          cipher,
          tx
        );

      await update({ workflowIntegrationId: SLACK_INTEGRATION_A, channels: SLACK_CHANNELS });
      expect(store.get("ch-1")!.name).toBe("Renamed");

      await expect(
        update({
          workflowIntegrationId: SLACK_INTEGRATION_A,
          channels: [...SLACK_CHANNELS, { id: "C0999ZZZZ", name: "general" }]
        })
      ).rejects.toThrow("needs permission to read organization settings");
    });

    test("does not need that permission for a Slack webhook channel", async () => {
      const { service } = buildService({ canReadSettings: false });
      await expect(
        createChannel(
          service,
          {
            name: "Slack",
            channelType: AlertChannelType.SLACK,
            config: { webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX" },
            orgId: "org-1",
            ...CHANNEL_INPUT
          },
          encryptor as never,
          tx
        )
      ).resolves.toBeDefined();
    });
  });
});
