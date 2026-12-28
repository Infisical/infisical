import { z } from "zod";

import {
  AlertPermissionAction,
  AlertTriggerType,
  formatUtcDate,
  parseAlertEventPayload,
  TAlertContext,
  TAlertPayload,
  TAlertPermissionInput,
  TEventAlertProvider,
  TFindEventTargetsInput
} from "@app/domains/platform/alerting/ce/module";
import { ProjectPermissionHoneyTokenActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { assertUnrestrictedAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { HoneyTokenStatus, HoneyTokenType } from "@app/ee/services/honey-token/honey-token-enums";
import {
  HONEY_TOKEN_RESOURCE_TYPE,
  HONEY_TOKEN_TRIGGERED_EVENT,
  HoneyTokenTriggeredPayloadSchema
} from "@app/ee/services/honey-token/honey-token-events";
import { HONEY_TOKEN_PROVIDER_MAP } from "@app/ee/services/honey-token/honey-token-provider-fns";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { resolveSecretPaths } from "@app/services/secret-folder/secret-folder-path-fns";

import { THoneyTokenAlertDALFactory, THoneyTokenWithLocation } from "./honey-token-alert-dal";

const HoneyTokenTriggeredConditionSchema = z.object({}).nullish();

export type THoneyTokenTarget = THoneyTokenWithLocation & {
  secretPath: string;
  trigger: z.infer<typeof HoneyTokenTriggeredPayloadSchema>;
};

export type THoneyTokenAlertProviderDep = {
  honeyTokenAlertDAL: Pick<THoneyTokenAlertDALFactory, "findHoneyTokensByIds" | "findHoneyTokenNamesByIds">;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
  secretsPermissionService: TSecretsPermissionService;
};

const providerName = (type: string) => HONEY_TOKEN_PROVIDER_MAP[type as HoneyTokenType]?.name ?? type;

// A target of a type this release doesn't know, written by a newer pod, shows no provider fields.
const $describeTrigger = (target: THoneyTokenTarget) =>
  HONEY_TOKEN_PROVIDER_MAP[target.honeyTokenType as HoneyTokenType]?.describeTrigger({
    honeyTokenName: target.honeyTokenName,
    eventName: target.trigger.eventName,
    sourceIp: target.trigger.sourceIp,
    region: target.trigger.awsRegion
  }) ?? { details: [] };

// The provider's own timestamp for the call, which can be minutes earlier than triggeredAt because the
// provider forwards events late. Shown as sent when it isn't a date, so the responder still sees it.
const formatEventTime = (eventTime: string) => {
  const parsed = new Date(eventTime);
  return Number.isNaN(parsed.getTime()) ? eventTime : formatUtcDate(parsed);
};

export const honeyTokenAlertProviderFactory = ({
  honeyTokenAlertDAL,
  folderDAL,
  secretsPermissionService
}: THoneyTokenAlertProviderDep): TEventAlertProvider<THoneyTokenTarget> => {
  const $loadHoneyTokensWithPath = async (honeyTokenIds: string[]) => {
    const honeyTokens = await honeyTokenAlertDAL.findHoneyTokensByIds(honeyTokenIds);
    // Tokens in an environment awaiting deletion keep their alerts (see the DAL), so their paths must resolve too.
    const paths = await resolveSecretPaths(folderDAL, honeyTokens, { includePendingDeletion: true });
    // A token whose path cannot be resolved is left out rather than treated as sitting at the root, which
    // would check permissions against the wrong path.
    return honeyTokens.flatMap((honeyToken) => {
      const secretPath = paths.get(honeyToken.folderId);
      return secretPath ? [{ ...honeyToken, secretPath }] : [];
    });
  };

  const findEventTargets = async (input: TFindEventTargetsInput): Promise<THoneyTokenTarget[]> => {
    if (input.eventType !== HONEY_TOKEN_TRIGGERED_EVENT) return [];

    const payload = parseAlertEventPayload(
      HoneyTokenTriggeredPayloadSchema,
      HONEY_TOKEN_TRIGGERED_EVENT,
      input.payload
    );

    const honeyTokens = await $loadHoneyTokensWithPath(input.targetIds);
    return honeyTokens
      .filter((honeyToken) => honeyToken.orgId === input.orgId && honeyToken.projectId === input.projectId)
      .map((honeyToken) => ({ ...honeyToken, trigger: payload }));
  };

  const buildViewUrl = async (alert: TAlertContext): Promise<string> => {
    const base = `${getConfig().SITE_URL}/organizations/${alert.orgId}/projects/secret-management/${alert.projectId}/overview`;
    if (!alert.resourceId) return base;

    const [honeyToken] = await $loadHoneyTokensWithPath([alert.resourceId]);
    if (!honeyToken) return base;

    const query = new URLSearchParams({ honeyTokenId: honeyToken.honeyTokenId, secretPath: honeyToken.secretPath });
    return `${base}?${query.toString()}`;
  };

  const buildPayload = (alert: TAlertContext, targets: THoneyTokenTarget[], viewUrl: string): TAlertPayload => {
    const [first] = targets;
    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        resourceType: alert.resourceType,
        ...(alert.resourceId ? { resourceId: alert.resourceId } : {}),
        viewUrl
      },
      eventKey: HONEY_TOKEN_TRIGGERED_EVENT,
      eventLabel: "Triggered",
      webhookType: "com.infisical.secret.honey-token.triggered",
      resourceKind: "Honey Token",
      resourceOwnerKind: "Honey Token",
      severity: "critical",
      summary: first ? `Honey token '${first.honeyTokenName}' was used in ${first.envName}` : "A honey token was used",
      items: targets.map((target) => ({
        id: target.honeyTokenId,
        title: target.honeyTokenName,
        fields: [
          { label: "Provider", value: providerName(target.honeyTokenType) },
          { label: "Environment", value: target.envName },
          { label: "Path", value: target.secretPath },
          { label: "Action", value: target.trigger.eventName },
          ...$describeTrigger(target).details,
          { label: "Event Time", value: formatEventTime(target.trigger.eventTime) },
          { label: "Triggered At", value: formatUtcDate(target.trigger.triggeredAt) }
        ]
      }))
    };
  };

  const $requireProject = (projectId?: string | null): string => {
    if (!projectId) {
      throw new BadRequestError({ message: "Honey token alerts must be managed within a project" });
    }
    return projectId;
  };

  const $loadInScopeHoneyToken = async (input: { orgId: string; projectId: string; resourceId: string }) => {
    const [honeyToken] = await $loadHoneyTokensWithPath([input.resourceId]);
    if (!honeyToken || honeyToken.orgId !== input.orgId || honeyToken.projectId !== input.projectId) {
      throw new NotFoundError({ message: `Honey token with ID '${input.resourceId}' not found in this project` });
    }
    return honeyToken;
  };

  // Without a resourceId there is nothing to bind-check: that is a test send from the create form, before
  // the token exists. Creating an alert without one is refused earlier, since this provider has no
  // scope-wide alerts. Only create and test sends call this, so an existing alert on a revoked token can
  // still be changed or deleted.
  const assertResourceInScope = async (input: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> => {
    const projectId = $requireProject(input.projectId);
    if (!input.resourceId) return;
    const honeyToken = await $loadInScopeHoneyToken({ orgId: input.orgId, projectId, resourceId: input.resourceId });
    if (honeyToken.honeyTokenStatus === HoneyTokenStatus.Revoked) {
      throw new BadRequestError({
        message: `Honey token '${honeyToken.honeyTokenName}' is revoked and can no longer be triggered, so it can't get an alert`
      });
    }
  };

  const assertPermission = async (input: TAlertPermissionInput): Promise<void> => {
    const projectId = $requireProject(input.projectId);
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor: input.actor, projectId });

    if (!input.resourceId) {
      if (input.action !== AlertPermissionAction.Read) {
        // A test send for a token that is still being created. It reads nothing back.
        permission.assert({
          action: ProjectPermissionHoneyTokenActions.Create,
          subject: ProjectPermissionSub.HoneyTokens
        });
        return;
      }

      // Listing without a token returns the alerts of every token in the project, so a read limited to some
      // environments or paths, or narrowed by a deny rule, would expose the rest.
      assertUnrestrictedAccess(permission, ProjectPermissionHoneyTokenActions.Read, ProjectPermissionSub.HoneyTokens);
      return;
    }

    const honeyToken = await $loadInScopeHoneyToken({ orgId: input.orgId, projectId, resourceId: input.resourceId });
    permission.assert({
      action:
        input.action === AlertPermissionAction.Read
          ? ProjectPermissionHoneyTokenActions.Read
          : ProjectPermissionHoneyTokenActions.Edit,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: honeyToken.envSlug,
        secretPath: honeyToken.secretPath
      }
    });
  };

  return {
    resourceType: HONEY_TOKEN_RESOURCE_TYPE,
    events: [
      {
        key: HONEY_TOKEN_TRIGGERED_EVENT,
        triggerType: AlertTriggerType.Event,
        conditionSchema: HoneyTokenTriggeredConditionSchema
      }
    ],
    findEventTargets,
    buildViewUrl,
    buildPayload,
    targetId: (target) => target.honeyTokenId,
    assertPermission,
    assertResourceInScope,
    recipientPolicy: { allowProjectAdmins: true, allowEmailAddresses: true },
    resolveProjectId: async ({ orgId, resourceId }) => {
      if (!resourceId) {
        throw new BadRequestError({ message: "Honey token alerts must be managed within a project" });
      }
      const [honeyToken] = await honeyTokenAlertDAL.findHoneyTokensByIds([resourceId]);
      if (!honeyToken || honeyToken.orgId !== orgId) {
        throw new NotFoundError({ message: `Honey token with ID '${resourceId}' not found` });
      }
      return honeyToken.projectId;
    },
    getResourceNames: async ({ orgId, resourceIds }) =>
      new Map(
        (await honeyTokenAlertDAL.findHoneyTokenNamesByIds(resourceIds, orgId)).map((honeyToken) => [
          honeyToken.id,
          honeyToken.name
        ])
      )
  };
};
