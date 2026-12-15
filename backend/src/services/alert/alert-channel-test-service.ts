import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError, RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TSmtpService } from "@app/services/smtp/smtp-service";

import {
  assertChannelConfigsAllowed,
  getChannelDefinition,
  mergeChannelConfigWithStored,
  parseChannelConfig
} from "./alert-channel-config-fns";
import { decryptChannelConfig, getAlertChannelCipher } from "./alert-channel-crypto-fns";
import { TAlertChannelDALFactory } from "./alert-channel-dal";
import { TAlertChannelRecipientDALFactory } from "./alert-channel-recipient-dal";
import { TAlertChannelServiceFactory } from "./alert-channel-service";
import { TAlertChannelDeps, TAlertRecipient } from "./alert-channel-types";
import { TAlertDALFactory } from "./alert-dal";
import { getRecipientBatches, getRecipientScope } from "./alert-principal-scope-fns";
import { getAlertResourceName, resolveAlertProjectId, TAlertProviderRegistry } from "./alert-provider-registry";
import { TAlertRecipientResolver } from "./alert-recipient-resolver";
import { TTestAlertChannelDTO, TTestAlertChannelResponse, TTestAlertChannelResult } from "./alert-service-types";
import { buildTestAlertPayload } from "./alert-test-payload-fns";
import { AlertPermissionAction, IResourceAlertProvider, TAlertRecipientScope } from "./alert-types";

export type TAlertChannelTestServiceFactoryDep = {
  alertChannelDAL: Pick<TAlertChannelDALFactory, "findById">;
  alertDAL: Pick<TAlertDALFactory, "findByChannelId" | "findActiveById">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "primaryNode">;
  alertRecipientResolver: Pick<TAlertRecipientResolver, "resolveMany">;
  alertChannelService: Pick<
    TAlertChannelServiceFactory,
    "validateRecipients" | "assertRecipientTypesAllowed" | "assertActorMayUseConfig" | "assertActorMayGroupRecipients"
  >;
  alertProviderRegistry: TAlertProviderRegistry;
  kmsDataKeyService: TKmsDataKeyService;
  smtpService: Pick<TSmtpService, "sendMail">;
  slackIntegrationDAL: TAlertChannelDeps["slackIntegrationDAL"];
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX" | "ttl">;
};

export type TAlertChannelTestServiceFactory = ReturnType<typeof alertChannelTestServiceFactory>;

const TEST_CHANNEL_ID = "test";
const MAX_TEST_RECIPIENTS = 10;
const MAX_ERROR_LENGTH = 300;

export const alertChannelTestServiceFactory = ({
  alertChannelDAL,
  alertDAL,
  alertChannelRecipientDAL,
  alertRecipientResolver,
  alertChannelService,
  alertProviderRegistry,
  kmsDataKeyService,
  smtpService,
  slackIntegrationDAL,
  keyStore
}: TAlertChannelTestServiceFactoryDep) => {
  const $assertCooldown = async (orgId: string, actorId: string, channelType: string) => {
    const key = KeyStorePrefixes.AlertChannelTestCooldown(orgId, actorId, channelType);
    const acquired = await keyStore.setItemWithExpiryNX(key, KeyStoreTtls.AlertChannelTestCooldownInSeconds, "1");
    if (acquired) return;

    const remaining = await keyStore.ttl(key);
    const seconds = remaining > 0 ? remaining : KeyStoreTtls.AlertChannelTestCooldownInSeconds;
    throw new RateLimitError({
      message: `You already sent a ${channelType} test in the last minute. Try again in ${seconds}s.`
    });
  };

  const $assertChannelOwnersPermit = async (channelId: string, dto: TTestAlertChannelDTO) => {
    const owners = await alertDAL.findByChannelId(channelId);
    if (owners.length === 0) {
      throw new NotFoundError({ message: `Channel with ID '${channelId}' was not found in this scope` });
    }

    for (const owner of owners) {
      if (owner.orgId !== dto.actor.org.id) {
        throw new NotFoundError({ message: `Channel with ID '${channelId}' was not found in this scope` });
      }

      const ownerProvider = alertProviderRegistry.get(owner.resourceType);
      if (!ownerProvider) {
        throw new BadRequestError({
          message: `No alert provider is registered for resource type '${owner.resourceType}'`
        });
      }

      // eslint-disable-next-line no-await-in-loop
      await ownerProvider.assertPermission({
        action: AlertPermissionAction.Edit,
        orgId: owner.orgId,
        projectId: owner.projectId,
        resourceId: owner.resourceId,
        actor: dto.actor
      });
    }
  };

  const $resolveConfig = async (dto: TTestAlertChannelDTO, projectId: string | null) => {
    const definition = getChannelDefinition(dto.channelType);
    const incoming = dto.config ?? {};

    if (!dto.channelId) {
      const config = parseChannelConfig(definition, dto.channelType, incoming);
      await alertChannelService.assertActorMayUseConfig({
        actor: dto.actor,
        channelType: dto.channelType,
        config
      });
      return config;
    }

    const channel = await alertChannelDAL.findById(dto.channelId);
    if (!channel || channel.orgId !== dto.actor.org.id || (channel.projectId ?? null) !== projectId) {
      throw new NotFoundError({ message: `Channel with ID '${dto.channelId}' was not found in this scope` });
    }
    if (channel.channelType !== dto.channelType) {
      throw new BadRequestError({
        message: `Channel '${dto.channelId}' is a ${channel.channelType} channel, not ${dto.channelType}`
      });
    }

    await $assertChannelOwnersPermit(channel.id, dto);

    const { decryptor } = await getAlertChannelCipher(kmsDataKeyService, {
      orgId: channel.orgId,
      projectId: channel.projectId
    });
    const stored = decryptChannelConfig<Record<string, unknown>>(channel.encryptedConfig, decryptor);

    const merged = mergeChannelConfigWithStored(dto.channelType, incoming, stored);
    const config = parseChannelConfig(definition, dto.channelType, merged);
    await alertChannelService.assertActorMayUseConfig({
      actor: dto.actor,
      channelType: dto.channelType,
      config,
      existingConfig: stored
    });
    return config;
  };

  const $resolveRecipients = async (
    dto: TTestAlertChannelDTO,
    scope: TAlertRecipientScope
  ): Promise<TAlertRecipient[]> => {
    const rows = dto.recipients ?? [];
    if (rows.length === 0) return [];

    if (scope.allowEmailAddresses) {
      await alertChannelService.validateRecipients(dto.actor.org.id, scope, rows);
    } else {
      alertChannelService.assertRecipientTypesAllowed(scope, rows);
    }

    const resolved = await alertRecipientResolver.resolveMany(
      new Map([[TEST_CHANNEL_ID, rows]]),
      { orgId: dto.actor.org.id, projectId: scope.projectId },
      alertChannelRecipientDAL.primaryNode()
    );
    return (resolved.get(TEST_CHANNEL_ID) ?? []).slice(0, MAX_TEST_RECIPIENTS);
  };

  const $toError = (err: unknown): string => {
    const message = err instanceof Error ? err.message : String(err);
    return message.slice(0, MAX_ERROR_LENGTH);
  };

  const $sendTest = async (
    dto: TTestAlertChannelDTO,
    projectId: string | null,
    provider: IResourceAlertProvider,
    config: Record<string, unknown>
  ): Promise<TTestAlertChannelResponse> => {
    const definition = getChannelDefinition(dto.channelType);
    const recipients = definition.directed ? await $resolveRecipients(dto, getRecipientScope(provider, projectId)) : [];
    if (definition.directed && recipients.length === 0) {
      return { success: false, error: `No ${dto.channelType} recipients could be resolved in this scope` };
    }

    // Last, so a rejected config or an unresolvable recipient doesn't spend the window.
    await $assertCooldown(dto.actor.org.id, dto.actor.principal.id, dto.channelType);

    const deps: TAlertChannelDeps = { smtpService, kmsDataKeyService, slackIntegrationDAL };
    const payload = buildTestAlertPayload({
      orgId: dto.actor.org.id,
      projectId,
      ...(provider.sendsAlertDescription ? { description: dto.description } : {}),
      ...(provider.getWebhookSource
        ? { alertId: dto.alertId, resourceId: dto.resourceId, getWebhookSource: provider.getWebhookSource }
        : {})
    });

    try {
      if (!definition.directed) {
        const result = await definition.send({ channelId: TEST_CHANNEL_ID, config, payload, deps });
        if (!result.success) return { success: false, error: result.error ?? "Delivery failed" };
        return { success: true, deliveredTo: 1, ...(result.error ? { error: result.error } : {}) };
      }

      const batches = getRecipientBatches(config, recipients);
      const results = await Promise.all(
        batches.map((batch) =>
          definition.send({ channelId: TEST_CHANNEL_ID, config, payload, recipients: batch, deps })
        )
      );
      const deliveredTo = batches.reduce(
        (total, batch, i) =>
          total + (results[i].success ? batch.length - (results[i].rejectedRecipients?.length ?? 0) : 0),
        0
      );
      if (deliveredTo === 0) {
        return { success: false, error: results.find((result) => result.error)?.error ?? "Delivery failed" };
      }
      const recipientCount = batches.reduce((total, batch) => total + batch.length, 0);
      if (deliveredTo < recipientCount) {
        return {
          success: true,
          deliveredTo,
          error: `${recipientCount - deliveredTo} of ${recipientCount} recipients didn't receive the test`
        };
      }
      return { success: true, deliveredTo };
    } catch (err) {
      const error = $toError(err);
      logger.info(
        { channelType: dto.channelType, error },
        `Alert channel test delivery failed [channelType=${dto.channelType}] [orgId=${dto.actor.org.id}]`
      );
      return { success: false, error };
    }
  };

  const testChannel = async (dto: TTestAlertChannelDTO): Promise<TTestAlertChannelResult> => {
    const provider = alertProviderRegistry.get(dto.resourceType);
    if (!provider) {
      throw new BadRequestError({
        message: `No alert provider is registered for resource type '${dto.resourceType}'`
      });
    }

    const projectId = await resolveAlertProjectId(provider, {
      orgId: dto.actor.org.id,
      projectId: dto.projectId,
      resourceId: dto.resourceId
    });

    let savedDescription: string | undefined;
    if (dto.alertId) {
      // Primary, so a test sent right after saving the alert shows the description that was just saved.
      const alert = await alertDAL.findActiveById(dto.alertId, { readFromPrimary: true });
      if (
        !alert ||
        alert.orgId !== dto.actor.org.id ||
        alert.resourceType !== dto.resourceType ||
        (alert.resourceId ?? null) !== (dto.resourceId ?? null) ||
        (alert.projectId ?? null) !== projectId
      ) {
        throw new NotFoundError({ message: `Alert with ID '${dto.alertId}' was not found in this scope` });
      }
      savedDescription = alert.description ?? undefined;
    }

    await provider.assertPermission({
      action: dto.alertId ? AlertPermissionAction.Edit : AlertPermissionAction.Create,
      orgId: dto.actor.org.id,
      projectId,
      resourceId: dto.resourceId,
      actor: dto.actor
    });
    await provider.assertResourceInScope({ orgId: dto.actor.org.id, projectId, resourceId: dto.resourceId });

    if (!dto.channelId) {
      await provider.assertChannelTypesAllowed?.({ orgId: dto.actor.org.id, channelTypes: [dto.channelType] });
    }

    const config = await $resolveConfig(dto, projectId);
    assertChannelConfigsAllowed(provider, [{ channelType: dto.channelType, config }]);
    await alertChannelService.assertActorMayGroupRecipients({
      actor: dto.actor,
      channelType: dto.channelType,
      config,
      recipients: dto.recipients ?? []
    });
    const resourceName = await getAlertResourceName(provider, dto.actor.org.id, dto.resourceId);
    // An empty string is the editor's cleared field, so only an omitted description falls back to the saved one.
    const description = dto.description ?? savedDescription;
    const result = await $sendTest({ ...dto, description }, projectId, provider, config);
    return { ...result, projectId, resourceName };
  };

  return { testChannel };
};
