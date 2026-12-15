import { z } from "zod";

import { TActorInput } from "@app/lib/types";

import { alertChannelTestServiceFactory, TAlertChannelTestServiceFactoryDep } from "./alert-channel-test-service";
import { TAlertChannelSendContext, TAlertPayload, TChannelResult } from "./alert-channel-types";
import { alertProviderRegistryFactory } from "./alert-provider-registry";
import { AlertTriggerType, IResourceAlertProvider, TAlertPermissionInput } from "./alert-types";
import { ALERT_CHANNEL_REGISTRY } from "./channels/alert-channel-registry";

// logger is `export let logger` assigned by initLogger(), which unit tests don't run, so the
// delivery-failure path (which logs) would otherwise dereference undefined. Mock it per-file.
vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

// The generic test payload reads SITE_URL, and initEnvConfig() doesn't run in unit tests.
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const RESOURCE_TYPE = "test.resource";
const ORG_ID = "org-1";
const ACTOR_ID = "actor-1";

const actor = {
  actor: { principal: { type: "user", id: ACTOR_ID, authMethod: null }, org: { id: ORG_ID } }
} as unknown as TActorInput;

const buildProvider = (opts?: {
  assertPermission?: (input: TAlertPermissionInput) => Promise<void>;
  resolvedProjectId?: string;
  blockedChannelTypes?: string[];
  webhookSource?: boolean;
  getResourceNames?: IResourceAlertProvider["getResourceNames"];
  sendsAlertDescription?: boolean;
  allowsOneEmailToAllRecipients?: boolean;
}) => {
  const provider: IResourceAlertProvider = {
    resourceType: RESOURCE_TYPE,
    sendsAlertDescription: opts?.sendsAlertDescription,
    allowsOneEmailToAllRecipients: opts?.allowsOneEmailToAllRecipients,
    events: [
      {
        key: "test.resource.expiration",
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: z.object({}).optional()
      }
    ],
    findScheduledTargets: async () => [],
    buildViewUrl: async () => "https://app.infisical.com/x",
    buildPayload: (alert, targets, viewUrl) =>
      ({
        alert: { id: alert.id, name: alert.name, orgId: alert.orgId, resourceType: alert.resourceType, viewUrl },
        eventKey: "test.resource.expiration",
        eventLabel: "Expiration",
        webhookType: "com.infisical.test.resource.expiration",
        resourceKind: "Test Resource",
        resourceOwnerKind: "Test Owner",
        severity: "critical",
        summary: "real summary",
        items: (targets as { id: string }[]).map((target) => ({ id: target.id, title: "sample" }))
      }) as TAlertPayload,
    targetId: () => "t",
    assertPermission: async (input) => {
      if (opts?.assertPermission) await opts.assertPermission(input);
    },
    assertResourceInScope: async () => {},
    assertChannelTypesAllowed: async ({ channelTypes }) => {
      const blocked = channelTypes.find((channelType) => opts?.blockedChannelTypes?.includes(channelType));
      if (blocked) throw new Error(`plan does not include ${blocked}`);
    },
    ...(opts?.resolvedProjectId ? { resolveProjectId: async () => opts.resolvedProjectId as string } : {}),
    ...(opts?.webhookSource
      ? { getWebhookSource: ({ alertId, resourceId }) => `/resources/${resourceId}/alerts/${alertId}` }
      : {}),
    ...(opts?.getResourceNames ? { getResourceNames: opts.getResourceNames } : {})
  };

  const registry = alertProviderRegistryFactory();
  registry.register(provider);
  return registry;
};

const buildKeyStore = () => {
  const keys = new Map<string, number>();
  return {
    acquired: [] as string[],
    setItemWithExpiryNX: async (key: string, expiryInSeconds: number | string, ...rest: string[]) => {
      void rest;
      if (keys.has(key)) return null;
      keys.set(key, Number(expiryInSeconds));
      return "OK" as const;
    },
    ttl: async (key: string) => keys.get(key) ?? -2
  };
};

const PRIMARY_DB = { primary: true };

const OWNING_ALERT = {
  id: "alert-1",
  description: "Rotate the key before Friday.",
  orgId: ORG_ID,
  projectId: null,
  resourceType: RESOURCE_TYPE,
  resourceId: "resource-1"
};

const buildDeps = (overrides?: {
  registry?: ReturnType<typeof alertProviderRegistryFactory>;
  channel?: Record<string, unknown> | null;
  channelOwners?: Record<string, unknown>[];
  recipients?: { email: string }[];
  keyStore?: ReturnType<typeof buildKeyStore>;
  assertActorMayGroupRecipients?: () => Promise<void>;
}) => {
  const keyStore = overrides?.keyStore ?? buildKeyStore();
  const resolverHandles: unknown[] = [];
  return {
    keyStore,
    resolverHandles,
    deps: {
      alertChannelRecipientDAL: { primaryNode: () => PRIMARY_DB },
      alertChannelDAL: {
        findById: async () => overrides?.channel ?? null
      },
      alertDAL: {
        findByChannelId: async () => overrides?.channelOwners ?? [OWNING_ALERT],
        // Stands in for a lagging replica: the saved alert is only visible on the primary.
        findActiveById: async (id: string, options?: { readFromPrimary?: boolean }) =>
          id === OWNING_ALERT.id && options?.readFromPrimary ? OWNING_ALERT : undefined
      },
      alertRecipientResolver: {
        resolveMany: async (rowsByChannel: Map<string, unknown[]>, _scope: unknown, tx?: unknown) => {
          resolverHandles.push(tx);
          return new Map([...rowsByChannel.keys()].map((channelId) => [channelId, overrides?.recipients ?? []]));
        }
      },
      alertChannelService: {
        validateRecipients: async () => {},
        assertRecipientTypesAllowed: () => {},
        assertActorMayUseConfig: async () => {},
        assertActorMayGroupRecipients: overrides?.assertActorMayGroupRecipients ?? (async () => {})
      },
      alertProviderRegistry: overrides?.registry ?? buildProvider(),
      kmsDataKeyService: {
        createCipherPairWithDataKey: async () => ({
          encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
          decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
        })
      },
      smtpService: { sendMail: async () => ({ rejected: [] }) },
      keyStore
    } as unknown as TAlertChannelTestServiceFactoryDep
  };
};

const stubSend = (
  channelType: "slack" | "email" | "webhook",
  impl: (ctx: TAlertChannelSendContext) => Promise<TChannelResult>
) => {
  const definition = ALERT_CHANNEL_REGISTRY[channelType];
  const original = definition.send;
  definition.send = impl;
  return () => {
    definition.send = original;
  };
};

describe("alertChannelTestService", () => {
  test("uses the provider's webhook source on a test send and main's source otherwise", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });
    try {
      const withSource = alertChannelTestServiceFactory(
        buildDeps({ registry: buildProvider({ webhookSource: true }) }).deps
      );
      await withSource.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        alertId: OWNING_ALERT.id,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      });
      expect(sent[0].payload.webhookSource).toBe(`/resources/resource-1/alerts/${OWNING_ALERT.id}`);
      expect(sent[0].payload.alert.resourceId).toBe("resource-1");

      const withoutSource = alertChannelTestServiceFactory(buildDeps().deps);
      await withoutSource.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/y" }
      });
      expect(sent[1].payload.webhookSource).toBeUndefined();
      expect(sent[1].payload.alert.resourceId).toBeUndefined();
    } finally {
      restore();
    }
  });

  const boundSlackTest = {
    ...actor,
    resourceType: RESOURCE_TYPE,
    resourceId: "resource-1",
    channelType: "slack" as never,
    config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
  };

  test("returns the name of the resource the test was sent for", async () => {
    const lookups: { orgId: string; resourceIds: string[] }[] = [];
    const restore = stubSend("slack", async () => ({ success: true }));

    try {
      const { deps } = buildDeps({
        registry: buildProvider({
          getResourceNames: async (input) => {
            lookups.push(input);
            return new Map([["resource-1", "Payments API"]]);
          }
        })
      });
      const service = alertChannelTestServiceFactory(deps);

      const result = await service.testChannel(boundSlackTest);

      expect(lookups).toEqual([{ orgId: ORG_ID, resourceIds: ["resource-1"] }]);
      expect(result.resourceName).toBe("Payments API");
    } finally {
      restore();
    }
  });

  test("shows the description the caller sends in the test notification, and none when it is blank", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    // A fresh key store per send, since the cooldown allows one test per channel type a minute.
    const sendTest = (dto: typeof boundSlackTest & { description?: string }) =>
      alertChannelTestServiceFactory(
        buildDeps({ registry: buildProvider({ sendsAlertDescription: true }) }).deps
      ).testChannel(dto);

    try {
      await sendTest({ ...boundSlackTest, description: " Page the on-call. " });
      await sendTest({ ...boundSlackTest, description: "  " });
      await sendTest(boundSlackTest);

      expect(sent.map((ctx) => ctx.payload.alert.description)).toEqual(["Page the on-call.", undefined, undefined]);
    } finally {
      restore();
    }
  });

  test("uses a saved alert's description when the caller sends none, and not when the caller cleared it", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    const sendTest = (description?: string) =>
      alertChannelTestServiceFactory(
        buildDeps({ registry: buildProvider({ sendsAlertDescription: true }) }).deps
      ).testChannel({
        ...boundSlackTest,
        alertId: OWNING_ALERT.id,
        ...(description === undefined ? {} : { description })
      });

    try {
      await sendTest();
      await sendTest("Page the on-call.");
      await sendTest("");

      expect(sent.map((ctx) => ctx.payload.alert.description)).toEqual([
        "Rotate the key before Friday.",
        "Page the on-call.",
        undefined
      ]);
    } finally {
      restore();
    }
  });

  test("leaves the description out when the provider doesn't send it, whether passed or saved", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    const sendTest = (dto: typeof boundSlackTest & { alertId?: string; description?: string }) =>
      alertChannelTestServiceFactory(buildDeps().deps).testChannel(dto);

    try {
      await sendTest({ ...boundSlackTest, description: "Page the on-call." });
      await sendTest({ ...boundSlackTest, alertId: OWNING_ALERT.id });

      expect(sent).toHaveLength(2);
      expect(sent.map((ctx) => ctx.payload.alert.description)).toEqual([undefined, undefined]);
    } finally {
      restore();
    }
  });

  test("sends nothing when the resource name lookup fails", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    try {
      const { deps } = buildDeps({
        registry: buildProvider({
          getResourceNames: async () => {
            throw new Error("lookup failed");
          }
        })
      });
      const service = alertChannelTestServiceFactory(deps);

      await expect(service.testChannel(boundSlackTest)).rejects.toThrow("lookup failed");
      expect(sent).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("sends a test through an undirected channel with the supplied config", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    try {
      const { deps } = buildDeps();
      const service = alertChannelTestServiceFactory(deps);

      const result = await service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      });

      expect(result).toEqual({
        success: true,
        deliveredTo: 1,
        projectId: null,
        resourceName: null
      });
      expect(sent).toHaveLength(1);
      expect(sent[0].config).toEqual({ webhookUrl: "https://hooks.slack.com/services/T/B/x" });
      // A test must never page an on-call rotation at the severity a real firing would carry.
      expect(sent[0].payload.severity).toBe("info");
      expect(sent[0].payload.summary).toContain("test notification from Infisical");
      // The payload is generic mock data: it must not carry the provider's resource type, and it
      // must always carry at least one item (PagerDuty sends one event per item).
      expect(sent[0].payload.alert.resourceType).not.toBe(RESOURCE_TYPE);
      expect(sent[0].payload.items.length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  test("resolves the project from the resource when projectId is omitted", async () => {
    const permissionInputs: TAlertPermissionInput[] = [];
    const restore = stubSend("slack", async () => ({ success: true }));

    try {
      const { deps } = buildDeps({
        registry: buildProvider({
          resolvedProjectId: "proj-resolved",
          assertPermission: async (input) => {
            permissionInputs.push(input);
          }
        })
      });
      const service = alertChannelTestServiceFactory(deps);

      const result = await service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      });

      expect(permissionInputs[0]?.projectId).toBe("proj-resolved");
      expect(result.projectId).toBe("proj-resolved");
    } finally {
      restore();
    }
  });

  test("applies the provider's plan gate to a new channel config", async () => {
    const restore = stubSend("slack", async () => ({ success: true }));
    try {
      const { deps } = buildDeps({ registry: buildProvider({ blockedChannelTypes: ["slack"] }) });
      const service = alertChannelTestServiceFactory(deps);

      await expect(
        service.testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelType: "slack" as never,
          config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
        })
      ).rejects.toThrow("plan does not include slack");
    } finally {
      restore();
    }
  });

  test("falls back to the stored secret when the config omits it", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("slack", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    try {
      const { deps } = buildDeps({
        channel: {
          id: "channel-1",
          orgId: ORG_ID,
          projectId: null,
          channelType: "slack",
          encryptedConfig: Buffer.from(JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/T/B/stored" }))
        }
      });
      const service = alertChannelTestServiceFactory(deps);

      const result = await service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelId: "channel-1",
        channelType: "slack" as never,
        config: {}
      });

      expect(result.success).toBe(true);
      expect(sent[0].config).toEqual({ webhookUrl: "https://hooks.slack.com/services/T/B/stored" });
    } finally {
      restore();
    }
  });

  test("does not send saved webhook credentials to a different URL", async () => {
    const sent: TAlertChannelSendContext[] = [];
    const restore = stubSend("webhook", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });

    try {
      const { deps } = buildDeps({
        channel: {
          id: "channel-1",
          orgId: ORG_ID,
          projectId: null,
          channelType: "webhook",
          encryptedConfig: Buffer.from(
            JSON.stringify({
              url: "https://example.com/hook",
              authType: "bearer",
              authCredentials: "abc"
            })
          )
        }
      });
      const service = alertChannelTestServiceFactory(deps);

      await expect(
        service.testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelId: "channel-1",
          channelType: "webhook" as never,
          config: {
            url: "https://attacker.example.net/hook",
            authType: "bearer"
          }
        })
      ).rejects.toThrow("Enter the authentication credentials again because the webhook URL changed");
      expect(sent).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("rejects a saved channel that belongs to another organization", async () => {
    const { deps } = buildDeps({
      channel: {
        id: "channel-1",
        orgId: "other-org",
        projectId: null,
        channelType: "slack",
        encryptedConfig: Buffer.from(JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/T/B/stored" }))
      }
    });
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelId: "channel-1",
        channelType: "slack" as never,
        config: {}
      })
    ).rejects.toThrow(/not found in this scope/);
  });

  test("authorizes a saved channel against the alert that owns it, not the requested resource", async () => {
    const checked: { action: string; resourceId?: string | null }[] = [];
    const registry = buildProvider({
      assertPermission: async (input) => {
        checked.push({ action: input.action, resourceId: input.resourceId });
        // The caller can edit their own resource but not the one the channel's alert watches.
        if (input.resourceId === OWNING_ALERT.resourceId) throw new Error("forbidden");
      }
    });
    const { deps } = buildDeps({
      registry,
      channel: {
        id: "channel-1",
        orgId: ORG_ID,
        projectId: null,
        channelType: "slack",
        encryptedConfig: Buffer.from(JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/T/B/stored" }))
      }
    });
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-the-caller-owns",
        channelId: "channel-1",
        channelType: "slack" as never,
        config: {}
      })
    ).rejects.toThrow("forbidden");

    expect(checked).toContainEqual({ action: "edit", resourceId: OWNING_ALERT.resourceId });
  });

  test("checks Edit instead of Create when testing from an existing alert", async () => {
    const actions: string[] = [];
    const restore = stubSend("slack", async () => ({ success: true }));
    const { deps } = buildDeps({
      registry: buildProvider({
        assertPermission: async (input) => {
          actions.push(input.action);
          if (input.action === "create") throw new Error("forbidden");
        }
      })
    });
    const service = alertChannelTestServiceFactory(deps);
    const dto = {
      ...actor,
      resourceType: RESOURCE_TYPE,
      resourceId: OWNING_ALERT.resourceId,
      channelType: "slack" as never,
      config: { webhookUrl: "https://hooks.slack.com/services/T/B/new" }
    };

    await expect(service.testChannel({ ...dto, alertId: OWNING_ALERT.id })).resolves.toMatchObject({ success: true });
    await expect(service.testChannel(dto)).rejects.toThrow("forbidden");
    restore();
    expect(actions).toEqual(["edit", "create"]);
  });

  test("rejects an alert id from another resource or that does not exist", async () => {
    const { deps } = buildDeps();
    const service = alertChannelTestServiceFactory(deps);
    const dto = {
      ...actor,
      resourceType: RESOURCE_TYPE,
      channelType: "slack" as never,
      config: { webhookUrl: "https://hooks.slack.com/services/T/B/new" }
    };

    await expect(
      service.testChannel({ ...dto, resourceId: "another-resource", alertId: OWNING_ALERT.id })
    ).rejects.toThrow(`Alert with ID '${OWNING_ALERT.id}' was not found in this scope`);
    await expect(
      service.testChannel({ ...dto, resourceId: OWNING_ALERT.resourceId, alertId: "missing-alert" })
    ).rejects.toThrow("Alert with ID 'missing-alert' was not found in this scope");
  });

  test("rejects a saved channel that no alert owns", async () => {
    const { deps } = buildDeps({
      channelOwners: [],
      channel: {
        id: "channel-1",
        orgId: ORG_ID,
        projectId: null,
        channelType: "slack",
        encryptedConfig: Buffer.from(JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/T/B/stored" }))
      }
    });
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelId: "channel-1",
        channelType: "slack" as never,
        config: {}
      })
    ).rejects.toThrow(/not found in this scope/);
  });

  test("rejects an invalid config before any cooldown is spent", async () => {
    const { deps, keyStore } = buildDeps();
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://example.com/not-slack" }
      })
    ).rejects.toThrow(/Invalid slack channel config/);

    // The window is still free, so a corrected config can be tested immediately.
    await expect(
      keyStore.setItemWithExpiryNX(`alert-channel-test-cooldown:${ORG_ID}:${ACTOR_ID}:slack`, 60, "1")
    ).resolves.toBe("OK");
  });

  test("holds a second test of the same channel type for the cooldown window", async () => {
    const restore = stubSend("slack", async () => ({ success: true }));

    try {
      const { deps } = buildDeps();
      const service = alertChannelTestServiceFactory(deps);
      const dto = {
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      };

      await expect(service.testChannel(dto)).resolves.toEqual({
        success: true,
        deliveredTo: 1,
        projectId: null,
        resourceName: null
      });
      await expect(service.testChannel(dto)).rejects.toThrow(/Try again in 60s/);
    } finally {
      restore();
    }
  });

  test("leaves other channel types testable while one is cooling down", async () => {
    const restoreSlack = stubSend("slack", async () => ({ success: true }));
    const restoreEmail = stubSend("email", async () => ({ success: true }));

    try {
      const { deps } = buildDeps({ recipients: [{ email: "a@example.com" }] });
      const service = alertChannelTestServiceFactory(deps);

      await service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      });

      await expect(
        service.testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelType: "email" as never,
          config: {},
          recipients: [{ principalType: "user" as never, principalId: "user-1" }]
        })
      ).resolves.toEqual({
        success: true,
        deliveredTo: 1,
        projectId: null,
        resourceName: null
      });
    } finally {
      restoreSlack();
      restoreEmail();
    }
  });

  test("sends one test message to all recipients only when the channel config turns it on", async () => {
    const sent: string[][] = [];
    const restore = stubSend("email", async (ctx) => {
      sent.push((ctx.recipients ?? []).map((recipient) => recipient.email));
      return { success: true };
    });
    const recipients = [{ email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" }];
    const dto = {
      ...actor,
      resourceType: RESOURCE_TYPE,
      channelType: "email" as never,
      recipients: [{ principalType: "user" as never, principalId: "user-1" }]
    };
    const service = () =>
      alertChannelTestServiceFactory(
        buildDeps({ recipients, registry: buildProvider({ allowsOneEmailToAllRecipients: true }) }).deps
      );

    try {
      await expect(
        service().testChannel({ ...dto, config: { sendOneEmailToAllRecipients: true } })
      ).resolves.toMatchObject({ success: true, deliveredTo: 3 });
      expect(sent).toEqual([["a@example.com", "b@example.com", "c@example.com"]]);

      sent.length = 0;
      await expect(service().testChannel({ ...dto, config: {} })).resolves.toMatchObject({
        success: true,
        deliveredTo: 3
      });
      expect(sent).toEqual([["a@example.com"], ["b@example.com"], ["c@example.com"]]);
    } finally {
      restore();
    }
  });

  test("resolves test recipients from the primary", async () => {
    const restore = stubSend("email", async () => ({ success: true }));
    const { deps, resolverHandles } = buildDeps({ recipients: [{ email: "a@example.com" }] });

    try {
      await alertChannelTestServiceFactory(deps).testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "email" as never,
        config: {},
        recipients: [{ principalType: "user" as never, principalId: "user-1" }]
      });
      expect(resolverHandles).toEqual([PRIMARY_DB]);
    } finally {
      restore();
    }
  });

  test("sends nothing when the caller may not group these recipients", async () => {
    const sent: unknown[] = [];
    const restore = stubSend("email", async (ctx) => {
      sent.push(ctx);
      return { success: true };
    });
    const { deps } = buildDeps({
      recipients: [{ email: "a@example.com" }],
      registry: buildProvider({ allowsOneEmailToAllRecipients: true }),
      assertActorMayGroupRecipients: async () => {
        throw new Error("You are not allowed to read on member");
      }
    });

    try {
      await expect(
        alertChannelTestServiceFactory(deps).testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelType: "email" as never,
          config: { sendOneEmailToAllRecipients: true },
          recipients: [{ principalType: "group" as never, principalId: "group-1" }]
        })
      ).rejects.toThrow("You are not allowed to read on member");
      expect(sent).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("leaves addresses the mail server refused out of deliveredTo", async () => {
    const restore = stubSend("email", async () => ({ success: true, rejectedRecipients: ["c@example.com"] }));
    const recipients = [{ email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" }];

    try {
      const service = alertChannelTestServiceFactory(
        buildDeps({ recipients, registry: buildProvider({ allowsOneEmailToAllRecipients: true }) }).deps
      );
      await expect(
        service.testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelType: "email" as never,
          config: { sendOneEmailToAllRecipients: true },
          recipients: [{ principalType: "user" as never, principalId: "user-1" }]
        })
      ).resolves.toMatchObject({ success: true, deliveredTo: 2, error: "1 of 3 recipients didn't receive the test" });
    } finally {
      restore();
    }
  });

  test("refuses one email to all recipients for an alert type that does not allow it", async () => {
    const send = vi.fn(async () => ({ success: true }));
    const restore = stubSend("email", send);

    try {
      const service = alertChannelTestServiceFactory(buildDeps({ recipients: [{ email: "a@example.com" }] }).deps);
      await expect(
        service.testChannel({
          ...actor,
          resourceType: RESOURCE_TYPE,
          channelType: "email" as never,
          config: { sendOneEmailToAllRecipients: true },
          recipients: [{ principalType: "user" as never, principalId: "user-1" }]
        })
      ).rejects.toThrow("This alert type sends a separate email to each recipient");
      expect(send).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test("reports a delivery failure instead of throwing", async () => {
    const restore = stubSend("slack", async () => {
      throw new Error("connect ECONNREFUSED");
    });

    try {
      const { deps } = buildDeps();
      const service = alertChannelTestServiceFactory(deps);

      const result = await service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      });

      expect(result).toEqual({
        success: false,
        error: "connect ECONNREFUSED",
        projectId: null,
        resourceName: null
      });
    } finally {
      restore();
    }
  });

  test("reports unresolvable recipients without spending the cooldown", async () => {
    const { deps, keyStore } = buildDeps({ recipients: [] });
    const service = alertChannelTestServiceFactory(deps);

    const result = await service.testChannel({
      ...actor,
      resourceType: RESOURCE_TYPE,
      channelType: "email" as never,
      config: {},
      recipients: [{ principalType: "user" as never, principalId: "outsider" }]
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/recipients could be resolved/);
    await expect(
      keyStore.setItemWithExpiryNX(`alert-channel-test-cooldown:${ORG_ID}:${ACTOR_ID}:email`, 60, "1")
    ).resolves.toBe("OK");
  });

  test("propagates the provider's permission decision", async () => {
    const registry = buildProvider({
      assertPermission: async () => {
        throw new Error("forbidden");
      }
    });
    const { deps } = buildDeps({ registry });
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: RESOURCE_TYPE,
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      })
    ).rejects.toThrow("forbidden");
  });

  test("rejects a resource type with no registered provider", async () => {
    const { deps } = buildDeps();
    const service = alertChannelTestServiceFactory(deps);

    await expect(
      service.testChannel({
        ...actor,
        resourceType: "unknown.resource",
        channelType: "slack" as never,
        config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" }
      })
    ).rejects.toThrow(/No alert provider is registered/);
  });
});
