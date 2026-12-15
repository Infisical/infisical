import { z } from "zod";

import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { TActorInput } from "@app/lib/types";

import { TAlertChannelInput } from "./alert-channel-service-types";
import { AlertChannelType, TAlertPayload } from "./alert-channel-types";
import { alertProviderRegistryFactory } from "./alert-provider-registry";
import { alertServiceFactory, TAlertServiceFactoryDep } from "./alert-service";
import {
  AlertAuditAction,
  AlertPrincipalType,
  AlertTriggerType,
  IResourceAlertProvider,
  TAlertPermissionInput
} from "./alert-types";

const RESOURCE_TYPE = "test.resource";

type TChannelRow = {
  id: string;
  name: string;
  channelType: AlertChannelType | string;
  enabled: boolean;
  orgId: string;
  projectId: string | null;
  recipients: { principalType: string; principalId: string }[];
  createdAt: Date;
  updatedAt: Date;
};

const buildService = (opts?: {
  assertPermission?: (input: TAlertPermissionInput) => Promise<void>;
  resourceScopeThrows?: boolean;
  duplicateExists?: boolean;
  createError?: Error;
  resolvedProjectId?: string;
  supportsScopeWideAlerts?: boolean;
  supportsMultipleAlertsPerEvent?: boolean;
  existingAlertCount?: number;
  atOrgScope?: boolean;
  allowsOneEmailToAllRecipients?: boolean;
}) => {
  const permissionCalls: TAlertPermissionInput[] = [];
  const gatedChannelTypeCalls: string[][] = [];
  const conditionScopeCalls: {
    projectId?: string | null;
    resourceId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }[] = [];
  const recipientProjectIds: (string | null)[] = [];
  const provider: IResourceAlertProvider = {
    resourceType: RESOURCE_TYPE,
    events: [
      {
        key: "test.resource.expiration",
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: z.object({ alertBefore: z.string() })
      },
      {
        key: "test.resource.opened",
        triggerType: AlertTriggerType.Event,
        conditionSchema: z.object({}).strict().nullish()
      }
    ],
    findScheduledTargets: async () => [],
    findEventTargets: async () => [],
    ...(opts?.atOrgScope ? { recipientPolicy: { atOrgScope: true } } : {}),
    buildViewUrl: async () => "https://app.infisical.com/x",
    buildPayload: () => ({}) as TAlertPayload,
    targetId: () => "t",
    assertPermission: async (input) => {
      permissionCalls.push(input);
      if (opts?.assertPermission) await opts.assertPermission(input);
    },
    assertResourceInScope: async (input) => {
      if (input.resourceId && opts?.resourceScopeThrows) throw new Error("resource out of scope");
    },
    assertChannelTypesAllowed: async ({ channelTypes }) => {
      gatedChannelTypeCalls.push(channelTypes);
    },
    ...(opts?.resolvedProjectId ? { resolveProjectId: async () => opts.resolvedProjectId as string } : {}),
    supportsScopeWideAlerts: opts?.supportsScopeWideAlerts,
    supportsMultipleAlertsPerEvent: opts?.supportsMultipleAlertsPerEvent,
    allowsOneEmailToAllRecipients: opts?.allowsOneEmailToAllRecipients,
    assertConditionInScope: async ({ projectId, resourceId, condition, previousCondition }) => {
      conditionScopeCalls.push({ projectId, resourceId, condition, previousCondition });
    }
  };
  const registry = alertProviderRegistryFactory();
  registry.register(provider);

  const alerts = new Map<string, Record<string, unknown>>();
  const channels = new Map<string, TChannelRow>(); // channelId -> row
  const memberships = new Map<string, string[]>(); // alertId -> channelIds
  const findFilters: Array<Record<string, unknown>> = [];
  let channelSeq = 0;

  const matches = (row: Record<string, unknown>, filter: Record<string, unknown>) => {
    const { $in: inFilter, ...equality } = filter as { $in?: Record<string, unknown[]> };
    const inMatch = Object.entries(inFilter ?? {}).every(([key, values]) => values.includes(row[key]));
    return inMatch && Object.entries(equality).every(([key, value]) => value === undefined || row[key] === value);
  };

  const detach = (channelId: string) => {
    memberships.forEach((ids, alertId) =>
      memberships.set(
        alertId,
        ids.filter((id) => id !== channelId)
      )
    );
  };

  const detachedSlackMessageAlertIds: string[] = [];
  const service = alertServiceFactory({
    alertHistoryDAL: { findLatestByAlertIds: async () => [] },
    alertDAL: {
      transaction: async (cb: (tx: unknown) => unknown) => cb({ raw: async () => undefined }),
      create: async (data: Record<string, unknown>) => {
        if (opts?.createError) throw opts.createError;
        const row = {
          id: "alert-1",
          ...data,
          condition: data.condition ? (JSON.parse(data.condition as string) as unknown) : null,
          createdAt: new Date(),
          updatedAt: new Date()
        };
        alerts.set(row.id, row);
        return row;
      },
      findActiveById: async (id: string) => alerts.get(id),
      findByIdForUpdate: async (id: string) => alerts.get(id),
      touchById: async (id: string) => {
        alerts.set(id, { ...alerts.get(id), updatedAt: new Date() });
        return alerts.get(id);
      },
      findWithChannelsForResources: async ({
        resourceType,
        resourceIds
      }: {
        resourceType: string;
        resourceIds: string[];
      }) =>
        [...alerts.values()]
          .filter((row) => row.resourceType === resourceType && resourceIds.includes(row.resourceId as string))
          .map((row) => ({
            ...row,
            channels: (memberships.get(row.id as string) ?? []).map((channelId) => {
              const channel = channels.get(channelId) as TChannelRow;
              return { id: channel.id, name: channel.name, channelType: channel.channelType, enabled: channel.enabled };
            })
          })),
      findActiveByScope: async (filter: Record<string, unknown>) => {
        findFilters.push(filter);
        return [...alerts.values()].filter((row) => matches(row, filter));
      },
      findScopedDuplicate: async () => (opts?.duplicateExists ? { id: "dup" } : undefined),
      countForResource: async () => opts?.existingAlertCount ?? 0,
      updateById: async (id: string, data: Record<string, unknown>) => {
        // Mirror knex, which throws "Empty .update() call detected!" on an empty patch.
        if (Object.keys(data).length === 0) throw new Error("Empty .update() call detected!");
        // Mirror the table's update trigger, which bumps updatedAt on every write.
        alerts.set(id, { ...alerts.get(id), ...data, updatedAt: new Date() });
        return alerts.get(id);
      },
      deleteById: async (id: string) => alerts.delete(id),
      find: async (filter: Record<string, unknown>) => [...alerts.values()].filter((row) => matches(row, filter)),
      delete: async (filter: Record<string, unknown>) => {
        const removed = [...alerts.values()].filter((row) => matches(row, filter));
        removed.forEach((row) => alerts.delete(row.id as string));
        return removed;
      }
    },
    alertChannelDAL: {
      findByAlertId: async (alertId: string) =>
        (memberships.get(alertId) ?? []).map((id) => channels.get(id)).filter(Boolean),
      findByAlertIds: async (alertIds: string[]) =>
        alertIds.flatMap((alertId) =>
          (memberships.get(alertId) ?? [])
            .map((id) => channels.get(id))
            .filter(Boolean)
            .map((c) => ({ ...(c as TChannelRow), alertId }))
        ),
      delete: async (filter: { $in?: { id?: string[] } }) => {
        const ids = filter.$in?.id ?? [];
        ids.forEach((id) => {
          channels.delete(id);
          detach(id);
        });
        return [];
      }
    },
    alertChannelMembershipDAL: {
      insertMany: async (data: Array<{ alertId: string; channelId: string }>) => {
        data.forEach(({ alertId, channelId }) =>
          memberships.set(alertId, [...(memberships.get(alertId) ?? []), channelId])
        );
        return data;
      }
    },
    // Prepared writes are the inputs passed straight through, so applying one is where a row appears.
    alertChannelService: {
      prepareChannelCreate: async (input: { recipientScope: { projectId: string | null } }) => {
        recipientProjectIds.push(input.recipientScope.projectId);
        return input;
      },
      prepareChannelUpdate: async (input: unknown) => input,
      applyChannelCreate: async (input: {
        name: string;
        channelType: AlertChannelType | string;
        enabled?: boolean;
        recipients?: { principalType: string; principalId: string }[];
        orgId: string;
        projectId?: string | null;
      }) => {
        channelSeq += 1;
        const row: TChannelRow = {
          id: `ch-${channelSeq}`,
          name: input.name,
          channelType: input.channelType,
          enabled: input.enabled ?? true,
          orgId: input.orgId,
          projectId: input.projectId ?? null,
          recipients: input.recipients ?? [],
          createdAt: new Date(),
          updatedAt: new Date()
        };
        channels.set(row.id, row);
        return row;
      },
      applyChannelUpdate: async (input: {
        channelId: string;
        name?: string;
        enabled?: boolean;
        recipients?: { principalType: string; principalId: string }[];
      }) => {
        const existing = channels.get(input.channelId) as TChannelRow;
        channels.set(input.channelId, {
          ...existing,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.recipients !== undefined ? { recipients: input.recipients } : {})
        });
        return {};
      },
      deleteChannel: async (channelId: string) => {
        channels.delete(channelId);
        detach(channelId);
      },
      getDetailsForChannels: async (chans: TChannelRow[]) =>
        chans.map((c) => ({
          id: c.id,
          name: c.name,
          channelType: c.channelType,
          enabled: c.enabled,
          config: {},
          recipients: c.recipients ?? []
        }))
    },
    kmsDataKeyService: {
      createCipherPairWithDataKey: async () => ({
        encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      })
    },
    alertProviderRegistry: registry,
    alertSlackMessageDAL: {
      detachFromAlerts: async (alertIds: string[]) => {
        detachedSlackMessageAlertIds.push(...alertIds);
      }
    }
  } as unknown as TAlertServiceFactoryDep);

  return {
    service,
    detachedSlackMessageAlertIds,
    permissionCalls,
    gatedChannelTypeCalls,
    conditionScopeCalls,
    recipientProjectIds,
    alerts,
    memberships,
    channels,
    findFilters
  };
};

const actor = {
  actor: { principal: { type: "user", id: "user-1", authMethod: null }, org: { id: "org-1" } }
} as unknown as TActorInput;

const emailChannel: TAlertChannelInput = {
  name: "email-ch",
  channelType: AlertChannelType.EMAIL,
  recipients: [{ principalType: AlertPrincipalType.USER, principalId: "user-1" }]
};

const webhookChannel: TAlertChannelInput = {
  name: "webhook-ch",
  channelType: AlertChannelType.WEBHOOK,
  config: { url: "https://example.com/hook" }
};

const validCreate = {
  name: "test-alert",
  resourceType: RESOURCE_TYPE,
  resourceId: "resource-1",
  eventType: "test.resource.expiration",
  condition: { alertBefore: "30d" },
  channels: [emailChannel, webhookChannel],
  ...actor
};

describe("alert service", () => {
  test("creates an alert, inlines channels, and checks Create permission", async () => {
    const { service, permissionCalls, memberships } = buildService();
    const alert = await service.createAlert(validCreate);

    expect(alert.id).toBe("alert-1");
    expect(alert.orgId).toBe("org-1");
    expect(alert.channels).toHaveLength(2);
    expect(alert.channels.map((c) => c.channelType).sort()).toEqual(
      [AlertChannelType.EMAIL, AlertChannelType.WEBHOOK].sort()
    );
    expect(memberships.get("alert-1")).toHaveLength(2);
    expect(permissionCalls[0].action).toBe("create");
  });

  test("validates channel recipients at org scope when the provider asks for it", async () => {
    const projectScoped = buildService({ resolvedProjectId: "proj-resolved" });
    await projectScoped.service.createAlert({ ...validCreate, projectId: undefined });
    expect(projectScoped.recipientProjectIds).toEqual(["proj-resolved", "proj-resolved"]);

    const orgScoped = buildService({ resolvedProjectId: "proj-resolved", atOrgScope: true });
    await orgScoped.service.createAlert({ ...validCreate, projectId: undefined });
    expect(orgScoped.recipientProjectIds).toEqual([null, null]);
  });

  test("builds the generic alert audit events", () => {
    const { service } = buildService();
    const alert = {
      id: "alert-1",
      name: "expiry",
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1",
      resourceName: "Resource One",
      eventType: "test.resource.expiration"
    };

    expect(service.getAuditEvent({ action: AlertAuditAction.Create, alert })).toEqual({
      type: "create-alert",
      metadata: {
        alertId: "alert-1",
        name: "expiry",
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        resourceName: "Resource One",
        eventType: "test.resource.expiration"
      }
    });
    expect(service.getAuditEvent({ action: AlertAuditAction.Update, alert })).toEqual({
      type: "update-alert",
      metadata: {
        alertId: "alert-1",
        name: "expiry",
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        resourceName: "Resource One",
        eventType: "test.resource.expiration"
      }
    });
    expect(service.getAuditEvent({ action: AlertAuditAction.Delete, alert })).toEqual({
      type: "delete-alert",
      metadata: {
        alertId: "alert-1",
        name: "expiry",
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        resourceName: "Resource One",
        eventType: "test.resource.expiration"
      }
    });
    expect(
      service.getAuditEvent({
        action: AlertAuditAction.TestChannel,
        test: {
          resourceType: RESOURCE_TYPE,
          resourceId: "resource-1",
          resourceName: null,
          channelType: "slack",
          success: true
        }
      })
    ).toEqual({
      type: "test-alert-channel",
      metadata: {
        channelId: undefined,
        channelType: "slack",
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        resourceName: null,
        success: true,
        deliveredTo: undefined,
        error: undefined
      }
    });
  });

  test("rejects an unknown resource type", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, resourceType: "nope.unknown" })).rejects.toThrow();
  });

  test("rejects a duplicate alert in the same scope", async () => {
    const { service } = buildService({ duplicateExists: true });
    await expect(service.createAlert(validCreate)).rejects.toThrow(/already exists/);
  });

  test("accepts another alert of the same event when the provider allows several", async () => {
    const { service, alerts } = buildService({ duplicateExists: true, supportsMultipleAlertsPerEvent: true });
    await service.createAlert(validCreate);
    expect(alerts.size).toBe(1);
  });

  test("refuses another alert once the resource has the maximum when the provider allows several", async () => {
    const { service, alerts } = buildService({ supportsMultipleAlertsPerEvent: true, existingAlertCount: 20 });
    await expect(service.createAlert(validCreate)).rejects.toThrow("can have at most 20 alerts");
    expect(alerts.size).toBe(0);
  });

  test("runs the provider resource-scope check when resourceId is set", async () => {
    const { service } = buildService({ resourceScopeThrows: true });
    await expect(service.createAlert({ ...validCreate, resourceId: "foreign-resource" })).rejects.toThrow(
      "resource out of scope"
    );
  });

  // triggerType comes from the provider's event definition, never the request. That's what keeps
  // event-triggered alerts out of the daily scan.
  test("stores the trigger type its event declares", async () => {
    const { service, alerts } = buildService();

    await service.createAlert(validCreate);
    expect([...alerts.values()][0].triggerType).toBe("scheduled");

    const { service: eventService, alerts: eventAlerts } = buildService();
    await eventService.createAlert({ ...validCreate, eventType: "test.resource.opened", condition: null });
    expect([...eventAlerts.values()][0].triggerType).toBe("event");
  });

  test("returns the trigger type so a client can tell a scheduled alert from an event one", async () => {
    const { service } = buildService();

    const created = await service.createAlert(validCreate);

    expect(created.triggerType).toBe("scheduled");
  });

  test("rejects a resource-less (scope-wide) alert as unsupported", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, resourceId: undefined })).rejects.toThrow(
      "must be bound to a specific resource"
    );
  });

  test("creates a resource-less alert when the provider supports scope-wide alerts", async () => {
    const { service } = buildService({ supportsScopeWideAlerts: true });
    const alert = await service.createAlert({ ...validCreate, resourceId: undefined, projectId: "proj-x" });
    expect(alert.resourceId).toBeNull();
    expect(alert.projectId).toBe("proj-x");
  });

  test("checks the condition's scope on create, and on update with the stored condition", async () => {
    const { service, conditionScopeCalls } = buildService();
    await service.createAlert(validCreate);
    await service.updateAlert({ alertId: "alert-1", condition: { alertBefore: "5d" }, ...actor });
    await service.updateAlert({ alertId: "alert-1", name: "renamed", ...actor });

    expect(conditionScopeCalls).toHaveLength(2);
    expect(conditionScopeCalls[0]).toMatchObject({ condition: { alertBefore: "30d" } });
    expect(conditionScopeCalls[1]).toMatchObject({ condition: { alertBefore: "5d" } });
    expect(conditionScopeCalls[1].previousCondition).toBeDefined();
  });

  test("rejects a condition that fails the provider schema", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, condition: { wrong: 1 } })).rejects.toThrow();
  });

  test("rejects a create with no condition when the provider requires one", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, condition: undefined })).rejects.toThrow(
      /Invalid alert condition/
    );
  });

  test("validates the condition against the event's own schema, not a provider-wide one", async () => {
    const { service } = buildService();
    await expect(
      service.createAlert({ ...validCreate, eventType: "test.resource.opened", condition: { alertBefore: "30d" } })
    ).rejects.toThrow(/Invalid alert condition/);
    const created = await service.createAlert({
      ...validCreate,
      resourceId: "resource-2",
      eventType: "test.resource.opened",
      condition: null
    });
    expect(created.condition).toBeNull();
  });

  test("update validates the condition against the stored event's schema", async () => {
    const { service } = buildService();
    await service.createAlert(validCreate);
    await expect(service.updateAlert({ alertId: "alert-1", condition: { alertBefore: 5 }, ...actor })).rejects.toThrow(
      /Invalid alert condition/
    );
    await expect(
      service.updateAlert({ alertId: "alert-1", condition: { alertBefore: "5d" }, ...actor })
    ).resolves.toBeDefined();
  });

  test("rejects an event type the provider does not support", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, eventType: "test.resource.renewal" })).rejects.toThrow();
  });

  test("propagates a permission denial from the provider", async () => {
    const { service } = buildService({
      assertPermission: async () => {
        throw new Error("forbidden");
      }
    });
    await expect(service.createAlert(validCreate)).rejects.toThrow("forbidden");
  });

  test("rejects an empty channel list", async () => {
    const { service } = buildService();
    await expect(service.createAlert({ ...validCreate, channels: [] })).rejects.toThrow(
      "At least one channel is required"
    );
  });

  const listBase = {
    resourceType: RESOURCE_TYPE,
    resourceId: null,
    eventType: "test.resource.expiration",
    condition: null,
    enabled: true,
    orgId: "org-1",
    createdAt: new Date(),
    updatedAt: new Date()
  };

  test("listing without a resource returns only resource-less alerts when the provider supports them", async () => {
    const { service, alerts } = buildService({ supportsScopeWideAlerts: true });
    alerts.set("bound", { id: "bound", name: "bound", projectId: "proj-x", ...listBase, resourceId: "resource-1" });
    alerts.set("scope-wide", { id: "scope-wide", name: "scope-wide", projectId: "proj-x", ...listBase });

    const listed = await service.listAlerts({ resourceType: RESOURCE_TYPE, projectId: "proj-x", ...actor });
    expect(listed.map((alert) => alert.id)).toEqual(["scope-wide"]);
  });

  test("create and list resolve the project from the resource when projectId is omitted", async () => {
    const { service, permissionCalls, findFilters } = buildService({ resolvedProjectId: "proj-resolved" });

    const created = await service.createAlert(validCreate);
    expect(created.projectId).toBe("proj-resolved");

    await service.listAlerts({ resourceType: RESOURCE_TYPE, resourceId: "resource-1", ...actor });
    expect(findFilters.at(-1)).toMatchObject({ projectId: "proj-resolved" });
    expect(permissionCalls.every((call) => call.projectId === "proj-resolved")).toBe(true);
  });

  test("accepts one email to all recipients only from an alert type that allows it, on create and update", async () => {
    const groupedEmail = { ...emailChannel, config: { sendOneEmailToAllRecipients: true } };
    const refusal = "This alert type sends a separate email to each recipient";

    const allowed = buildService({ allowsOneEmailToAllRecipients: true });
    await expect(allowed.service.createAlert({ ...validCreate, channels: [groupedEmail] })).resolves.toMatchObject({
      id: "alert-1"
    });

    const refused = buildService();
    await expect(refused.service.createAlert({ ...validCreate, channels: [groupedEmail] })).rejects.toThrow(refusal);

    const created = await refused.service.createAlert(validCreate);
    const existingEmail = created.channels.find((c) => c.channelType === AlertChannelType.EMAIL)!;
    await expect(
      refused.service.updateAlert({
        alertId: created.id,
        channels: [{ ...groupedEmail, id: existingEmail.id }],
        ...actor
      })
    ).rejects.toThrow(refusal);
  });

  test("refuses an update that lists the same channel twice", async () => {
    const { service } = buildService();
    const created = await service.createAlert(validCreate);
    const existingWebhook = created.channels.find((c) => c.channelType === AlertChannelType.WEBHOOK)!;
    const entry = { id: existingWebhook.id, name: existingWebhook.name, channelType: AlertChannelType.WEBHOOK };

    await expect(service.updateAlert({ alertId: "alert-1", channels: [entry, entry], ...actor })).rejects.toThrow(
      "Each channel can appear only once in an update"
    );
  });

  test("update gates every new channel, even when the alert already has one of that type", async () => {
    const { service, gatedChannelTypeCalls } = buildService();
    const created = await service.createAlert(validCreate);
    const existingWebhook = created.channels.find((c) => c.channelType === AlertChannelType.WEBHOOK)!;

    await service.updateAlert({
      alertId: "alert-1",
      channels: [
        { id: existingWebhook.id, name: existingWebhook.name, channelType: AlertChannelType.WEBHOOK },
        { name: "second-webhook", channelType: AlertChannelType.WEBHOOK, config: { url: "https://example.com/2" } }
      ],
      ...actor
    });

    expect(gatedChannelTypeCalls.at(-1)).toEqual([AlertChannelType.WEBHOOK]);
  });

  test("update does not gate channels the alert already has, so a downgraded plan can still edit the alert", async () => {
    const { service, gatedChannelTypeCalls } = buildService();
    const created = await service.createAlert(validCreate);

    await service.updateAlert({
      alertId: "alert-1",
      channels: created.channels.map((c) => ({
        id: c.id,
        name: c.name,
        channelType: c.channelType as AlertChannelType
      })),
      ...actor
    });

    expect(gatedChannelTypeCalls.at(-1)).toEqual([]);
  });

  test("update gates a disabled channel being enabled again", async () => {
    const { service, gatedChannelTypeCalls } = buildService();
    const created = await service.createAlert(validCreate);
    const email = created.channels.find((c) => c.channelType === AlertChannelType.EMAIL)!;
    const webhook = created.channels.find((c) => c.channelType === AlertChannelType.WEBHOOK)!;

    await service.updateAlert({
      alertId: "alert-1",
      channels: [
        { id: email.id, name: email.name, channelType: AlertChannelType.EMAIL, enabled: false },
        { id: webhook.id, name: webhook.name, channelType: AlertChannelType.WEBHOOK, enabled: false }
      ],
      ...actor
    });
    expect(gatedChannelTypeCalls.at(-1)).toEqual([]);

    await service.updateAlert({
      alertId: "alert-1",
      channels: [
        { id: email.id, name: email.name, channelType: AlertChannelType.EMAIL },
        { id: webhook.id, name: webhook.name, channelType: AlertChannelType.WEBHOOK, enabled: true }
      ],
      ...actor
    });
    expect(gatedChannelTypeCalls.at(-1)).toEqual([AlertChannelType.WEBHOOK]);
  });

  test("refuses more channels than an alert can hold", async () => {
    const { service } = buildService();
    const channels = Array.from({ length: 11 }, (_, i) => ({
      name: `hook-${i}`,
      channelType: AlertChannelType.WEBHOOK,
      config: { url: `https://example.com/${i}` }
    }));
    await expect(service.createAlert({ ...validCreate, channels })).rejects.toThrow(
      "An alert can have at most 10 channels, and this would leave it with 11"
    );

    await service.createAlert(validCreate);
    await expect(service.updateAlert({ alertId: "alert-1", channels, ...actor })).rejects.toThrow(
      "An alert can have at most 10 channels, and this would leave it with 11"
    );
  });

  describe("an alert a service keeps on its own resource", () => {
    const resourceAlert = (recipientIds: string[]) => ({
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1",
      projectId: "proj-1",
      eventType: "test.resource.opened",
      name: "Resource alert",
      channels: {
        replaceRecipients: {
          channelType: AlertChannelType.EMAIL,
          recipients: recipientIds.map((principalId) => ({ principalType: AlertPrincipalType.USER, principalId }))
        }
      },
      ...actor
    });
    const tx = {} as never;

    test("is written only when applied", async () => {
      const { service, alerts, channels } = buildService();
      const prepared = await service.prepareAlertForResource(resourceAlert(["user-1"]));
      expect(alerts.size).toBe(0);
      expect(channels.size).toBe(0);

      await service.applyPreparedAlert(prepared, tx);
      expect(alerts.size).toBe(1);
      expect([...channels.values()].map((c) => c.name)).toEqual(["Email"]);
    });

    test("spreads recipients over as many email channels as they need", async () => {
      const { service, channels } = buildService();
      const recipientIds = Array.from({ length: 45 }, (_, i) => `user-${i}`);
      await service.applyPreparedAlert(await service.prepareAlertForResource(resourceAlert(recipientIds)), tx);

      expect([...channels.values()].map((c) => [c.name, c.recipients.length])).toEqual([
        ["Email", 20],
        ["Email 2", 20],
        ["Email 3", 5]
      ]);
    });

    test("updates the existing alert, reusing its email channel and keeping its other channels", async () => {
      const { service, alerts, channels } = buildService();
      await service.createAlert({ ...validCreate, eventType: "test.resource.opened", condition: null });
      const [emailBefore, webhookBefore] = [...channels.values()];

      await service.applyPreparedAlert(await service.prepareAlertForResource(resourceAlert(["user-2"])), tx);

      expect(alerts.size).toBe(1);
      expect([...channels.values()]).toEqual([
        expect.objectContaining({
          id: emailBefore.id,
          name: "email-ch",
          recipients: [expect.objectContaining({ principalId: "user-2" })]
        }),
        expect.objectContaining({ id: webhookBefore.id, name: "webhook-ch" })
      ]);
    });

    test("refuses a save prepared before another save was applied", async () => {
      const { service, alerts, channels } = buildService();
      await service.createAlert({ ...validCreate, eventType: "test.resource.opened", condition: null });
      alerts.set("alert-1", { ...alerts.get("alert-1"), updatedAt: new Date(0) });

      const first = await service.prepareAlertForResource(resourceAlert(["user-2"]));
      const second = await service.prepareAlertForResource(resourceAlert(["user-3"]));
      await service.applyPreparedAlert(first, tx);

      await expect(service.applyPreparedAlert(second, tx)).rejects.toThrow("changed while you were saving");
      expect([...channels.values()][0].recipients).toEqual([expect.objectContaining({ principalId: "user-2" })]);
    });
  });

  describe("an alert chosen for a resource that is still being created", () => {
    const newResourceAlert = {
      resourceType: RESOURCE_TYPE,
      resourceId: "new-resource",
      projectId: "proj-1",
      eventType: "test.resource.opened",
      name: "New resource alert",
      channels: [emailChannel, webhookChannel],
      ...actor
    };
    const tx = {} as never;

    test("is written only when applied, as the actor who chose it", async () => {
      const { service, alerts, channels } = buildService();
      const prepared = await service.prepareAlertForNewResource(newResourceAlert);
      expect(alerts.size).toBe(0);

      await service.applyPreparedAlert(prepared, tx);
      expect([...alerts.values()]).toEqual([
        expect.objectContaining({
          resourceId: "new-resource",
          projectId: "proj-1",
          createdByActorId: "user-1",
          enabled: true
        })
      ]);
      expect([...channels.values()].map((c) => c.name)).toEqual(["email-ch", "webhook-ch"]);
    });

    test("leaves the resource checks to the caller, since the resource doesn't exist yet", async () => {
      const { service, permissionCalls } = buildService({ resourceScopeThrows: true });
      await service.prepareAlertForNewResource(newResourceAlert);
      expect(permissionCalls).toHaveLength(0);
    });

    test("still checks its channels", async () => {
      const { service, gatedChannelTypeCalls, recipientProjectIds } = buildService();
      await expect(service.prepareAlertForNewResource({ ...newResourceAlert, channels: [] })).rejects.toThrow(
        "At least one channel is required"
      );

      await service.prepareAlertForNewResource(newResourceAlert);
      expect(gatedChannelTypeCalls.at(-1)).toEqual([AlertChannelType.EMAIL, AlertChannelType.WEBHOOK]);
      expect(recipientProjectIds).toEqual(["proj-1", "proj-1"]);
    });
  });

  test("update rejects an empty channel list", async () => {
    const { service } = buildService();
    await service.createAlert(validCreate);
    await expect(service.updateAlert({ alertId: "alert-1", channels: [], ...actor })).rejects.toThrow(
      "At least one channel is required"
    );
  });

  test("checks Delete permission before deleting an alert", async () => {
    const { service, permissionCalls } = buildService();
    await service.createAlert(validCreate);

    await service.deleteAlert({ alertId: "alert-1", ...actor });

    expect(permissionCalls.map((call) => call.action)).toContain("delete");
  });

  test("drops the alert's Slack messages when an admin deletes the alert", async () => {
    const { service, detachedSlackMessageAlertIds } = buildService();
    await service.createAlert(validCreate);

    await service.deleteAlert({ alertId: "alert-1", ...actor });

    expect(detachedSlackMessageAlertIds).toEqual([]);
  });

  // The resource's deletion closes its requests, so their messages still get that update.
  test("keeps the alert's Slack messages when its resource is deleted", async () => {
    const { service, detachedSlackMessageAlertIds, alerts } = buildService();
    await service.createAlert(validCreate);
    const { resourceId } = alerts.get("alert-1") as { resourceId: string };

    await service.deleteAlertsForDeletedResource({ resourceType: RESOURCE_TYPE, resourceId });

    expect(alerts.size).toBe(0);
    expect(detachedSlackMessageAlertIds).toEqual(["alert-1"]);
  });

  test("a concurrent duplicate create surfaces as a readable error, not a 500", async () => {
    const { service } = buildService({
      createError: new DatabaseError({ error: { code: DatabaseErrorCode.UniqueViolation }, name: "Create" })
    });
    await expect(service.createAlert(validCreate)).rejects.toThrow(
      "An alert for this resource and event already exists"
    );
  });
});

describe("an alert another org owns", () => {
  const otherOrgActor: TActorInput = {
    actor: actorContext({ principal: userPrincipal({ id: "user-2" }), org: actorOrg({ id: "org-2" }) })
  };
  const notFound = "Alert with ID 'alert-1' not found";

  test("answers 404 on get, update and delete, before any permission check", async () => {
    const { service, permissionCalls, alerts } = buildService();
    await service.createAlert(validCreate);
    permissionCalls.length = 0;

    await expect(service.getAlertById({ alertId: "alert-1", ...otherOrgActor })).rejects.toThrow(notFound);
    await expect(service.updateAlert({ alertId: "alert-1", name: "renamed", ...otherOrgActor })).rejects.toThrow(
      notFound
    );
    await expect(service.deleteAlert({ alertId: "alert-1", ...otherOrgActor })).rejects.toThrow(notFound);

    expect(permissionCalls).toHaveLength(0);
    expect(alerts.get("alert-1")?.name).toBe("test-alert");
  });

  test("is read as usual by its own org", async () => {
    const { service } = buildService();
    await service.createAlert(validCreate);

    await expect(service.getAlertById({ alertId: "alert-1", ...actor })).resolves.toMatchObject({ id: "alert-1" });
  });
});

describe("deleteAlertsByIds", () => {
  test("deletes the named alerts with their channels and leaves the rest", async () => {
    const { service, alerts, memberships, channels } = buildService();
    ["only", "multi"].forEach((id) => alerts.set(id, { id, resourceType: RESOURCE_TYPE, projectId: "project-1" }));
    channels.set("ch-only", { id: "ch-only" } as never);
    memberships.set("only", ["ch-only"]);

    const deleted = await service.deleteAlertsByIds(["only"], {} as never);

    expect(deleted).toBe(1);
    expect([...alerts.keys()]).toEqual(["multi"]);
    expect(channels.has("ch-only")).toBe(false);
  });
});

describe("copyAlertsToResource", () => {
  test("copies every channel column, including the Slack integration it posts through", async () => {
    const createdChannels: Record<string, unknown>[] = [];
    const service = alertServiceFactory({
      alertDAL: {
        find: async () => [
          { id: "alert-1", name: "reminder", resourceType: RESOURCE_TYPE, resourceId: "from", condition: null }
        ],
        create: async (data: Record<string, unknown>) => ({ ...data, id: "alert-2" })
      },
      alertChannelDAL: {
        findByAlertIds: async () => [
          {
            id: "ch-1",
            alertId: "alert-1",
            name: "Slack",
            channelType: AlertChannelType.SLACK_APP,
            encryptedConfig: Buffer.from("{}"),
            workflowIntegrationId: "wi-1",
            enabled: true,
            orgId: "org-1",
            projectId: "proj-1",
            createdByActorId: "user-1",
            createdByActorType: "user",
            createdAt: new Date(),
            updatedAt: new Date()
          }
        ],
        create: async (data: Record<string, unknown>) => {
          createdChannels.push(data);
          return { ...data, id: "ch-2" };
        }
      },
      alertChannelMembershipDAL: { insertMany: async () => [] },
      alertChannelRecipientDAL: { findByChannelIds: async () => [], insertMany: async () => [] }
    } as unknown as TAlertServiceFactoryDep);

    await service.copyAlertsToResource(
      { resourceType: RESOURCE_TYPE, projectId: "proj-1", fromResourceId: "from", toResourceId: "to" },
      {} as never
    );

    expect(createdChannels).toHaveLength(1);
    expect(createdChannels[0]).toMatchObject({
      channelType: AlertChannelType.SLACK_APP,
      workflowIntegrationId: "wi-1"
    });
    expect(createdChannels[0]).not.toHaveProperty("id");
    expect(createdChannels[0]).not.toHaveProperty("alertId");
  });
});
