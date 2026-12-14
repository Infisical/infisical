import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  TConnectionAccessService,
  AppConnectionProvider,
  decryptAppConnection
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { assertIndividualGatewayAllowed } from "@app/ee/services/gateway-pool/gateway-pool-policy-fns";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2DALFactory } from "@app/ee/services/gateway-v2/gateway-v2-dal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { TPamAccountSettingsOverrides } from "../pam-account-template/pam-account-template-schemas";
import {
  PAM_DEVICE_POSTURE_PROVIDER_APPS,
  PAM_DEVICE_POSTURE_PROVIDER_NAMES
} from "../pam-device-posture/pam-device-posture-enums";
import { TPamDevicePosturePolicy } from "../pam-device-posture/pam-device-posture-schemas";
import {
  describeRecordingConnectionApps,
  isExternalRecordingBackend,
  PAM_RECORDING_BACKEND_DETAILS,
  PAM_RECORDING_CONNECTION_APP_NAMES,
  PAM_RECORDING_CONNECTION_APPS,
  TPamExternalRecordingBackend
} from "../pam-session-recording/pam-recording-backends";
import {
  buildExternalRecordingConfig,
  getOverrideRecordingLocation,
  getRecordingLocation,
  getTemplateRecordingBackend,
  TPamRecordingLocation
} from "../pam-session-recording/pam-recording-config-fns";
import { PAM_RECORDING_STORAGE_FACTORY_MAP } from "../pam-session-recording/pam-recording-storage-factory";
import { normalizeKeyPrefix, TPamRecordingResolvedConfig } from "../pam-session-recording/pam-recording-storage-types";

export type TPamValidatorDeps = {
  orgPermissionService: TOrgPermissionService;
  gatewayV2DAL: Pick<TGatewayV2DALFactory, "findOne">;
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveAttachableGatewayFromPool">;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "saveRefreshedCredentials">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  orgDAL: Pick<TOrgDALFactory, "findById">;
};

export const validateGatewayAttachment = async (
  {
    orgPermissionService,
    gatewayV2DAL,
    gatewayPoolService,
    orgDAL
  }: Pick<TPamValidatorDeps, "orgPermissionService" | "gatewayV2DAL" | "gatewayPoolService" | "orgDAL">,
  gwId: string | null | undefined,
  poolId: string | null | undefined,
  ctx: TActorContext,
  // Feeds the org's gateway pool requirement; see assertIndividualGatewayAllowed.
  { previousGatewayId, inheritedFrom }: { previousGatewayId?: string | null; inheritedFrom?: string } = {}
) => {
  if (gwId) {
    const gw = await gatewayV2DAL.findOne({ id: gwId, orgId: ctx.org.id });
    if (!gw) {
      throw new NotFoundError({ message: "Gateway not found in your organization" });
    }

    const orgPermission = await orgPermissionService.getOrgPermission({ actor: ctx });
    orgPermission.assert({
      action: OrgPermissionGatewayActions.AttachGateways,
      subject: OrgPermissionSubjects.Gateway
    });

    await assertIndividualGatewayAllowed({
      orgDAL,
      orgId: ctx.org.id,
      gatewayId: gwId,
      previousGatewayId,
      inheritedFrom
    });
  }
  if (poolId) {
    await gatewayPoolService.resolveAttachableGatewayFromPool({
      poolId,
      orgId: ctx.org.id,
      actor: ctx
    });
  }
};

const enforceAppConnectionConnect = async (
  {
    orgPermissionService,
    connectionAccessService
  }: Pick<TPamValidatorDeps, "orgPermissionService" | "connectionAccessService">,
  connectionId: string,
  ctx: TActorContext
) => {
  const conn = await connectionAccessService.findById(connectionId);
  if (!conn) {
    throw new NotFoundError({ message: "Recording connection not found" });
  }

  if (!PAM_RECORDING_CONNECTION_APPS.includes(conn.app as AppConnectionProvider)) {
    throw new BadRequestError({
      message: `Recording connection must be an ${PAM_RECORDING_CONNECTION_APP_NAMES} connection`
    });
  }

  if (conn.orgId !== ctx.org.id) {
    throw new NotFoundError({ message: "Recording connection not found" });
  }

  // PAM recording connections are org-scoped. Org-level Connect does not authorize a project-scoped
  // connection (that requires project-level Connect on its own project), so reject them outright.
  if (conn.projectId) {
    throw new BadRequestError({ message: "Recording connection must be an organization-level connection" });
  }

  const orgPermission = await orgPermissionService.getOrgPermission({ actor: ctx, orgId: conn.orgId });
  orgPermission.assert({
    action: OrgPermissionAppConnectionActions.Connect,
    subject: OrgPermissionSubjects.AppConnections,
    fields: { connectionId }
  });

  return conn;
};

export const validateRecordingConnection = async (
  deps: Pick<TPamValidatorDeps, "orgPermissionService" | "connectionAccessService">,
  connectionId: string | null | undefined,
  ctx: TActorContext
) => {
  if (connectionId) {
    await enforceAppConnectionConnect(deps, connectionId, ctx);
  }
};

// Only connections the policy didn't already use are checked, so an admin without Connect on them can still edit the template
export const validateDevicePostureConnections = async (
  {
    orgPermissionService,
    connectionAccessService
  }: Pick<TPamValidatorDeps, "orgPermissionService" | "connectionAccessService">,
  policy: TPamDevicePosturePolicy | null,
  previous: TPamDevicePosturePolicy | null,
  ctx: TActorContext
) => {
  const previousIds = new Set((previous?.providers ?? []).map((config) => config.connectionId));
  for await (const config of policy?.providers ?? []) {
    // eslint-disable-next-line no-continue
    if (previousIds.has(config.connectionId)) continue;
    const name = PAM_DEVICE_POSTURE_PROVIDER_NAMES[config.provider];
    const conn = await connectionAccessService.findById(config.connectionId);
    if (!conn || conn.orgId !== ctx.org.id) {
      throw new NotFoundError({ message: `${name} connection not found` });
    }
    if (conn.app !== PAM_DEVICE_POSTURE_PROVIDER_APPS[config.provider]) {
      throw new BadRequestError({ message: `The ${name} device check needs a ${name} connection` });
    }
    if (conn.projectId) {
      throw new BadRequestError({ message: `The ${name} connection must be an organization-level connection` });
    }
    const orgPermission = await orgPermissionService.getOrgPermission({ actor: ctx, orgId: conn.orgId });
    orgPermission.assert({
      action: OrgPermissionAppConnectionActions.Connect,
      subject: OrgPermissionSubjects.AppConnections,
      fields: { connectionId: config.connectionId }
    });
  }
};

export const validateRecordingStorageConfig = async (
  deps: Pick<
    TPamValidatorDeps,
    "orgPermissionService" | "connectionAccessService" | "kmsDataKeyService" | "instanceConfigService"
  >,
  connectionId: string,
  location: TPamRecordingLocation,
  ctx: TActorContext
): Promise<TPamRecordingResolvedConfig> => {
  const raw = await enforceAppConnectionConnect(deps, connectionId, ctx);
  const { name, connectionApps } = PAM_RECORDING_BACKEND_DETAILS[location.backend];
  if (!connectionApps.includes(raw.app as AppConnectionProvider)) {
    throw new BadRequestError({
      message: `${name} recordings need ${describeRecordingConnectionApps(location.backend)}`
    });
  }

  const appConnection = await decryptAppConnection(raw, deps.kmsDataKeyService);
  const resolvedConfig = await buildExternalRecordingConfig(location, appConnection, deps.instanceConfigService);
  await PAM_RECORDING_STORAGE_FACTORY_MAP[location.backend]().validateConfig({ config: resolvedConfig });

  return resolvedConfig;
};

export const resolveOverridesRecordingConfig = async (
  deps: Pick<
    TPamValidatorDeps,
    "orgPermissionService" | "connectionAccessService" | "kmsDataKeyService" | "instanceConfigService"
  >,
  templateSettings: unknown,
  settingsOverrides: TPamAccountSettingsOverrides | null | undefined,
  effectiveConnectionId: string | null | undefined,
  ctx: TActorContext,
  // an account that overrides only the connection still records to the location it inherits
  { inheritLocation }: { inheritLocation: boolean }
): Promise<TPamRecordingResolvedConfig | null> => {
  const backend = getTemplateRecordingBackend(templateSettings);
  const overriddenBackends = (Object.keys(PAM_RECORDING_BACKEND_DETAILS) as TPamExternalRecordingBackend[]).filter(
    (candidate) => settingsOverrides?.[PAM_RECORDING_BACKEND_DETAILS[candidate].settingsKey]
  );
  const mismatched = isExternalRecordingBackend(backend)
    ? overriddenBackends.find((candidate) => candidate !== backend)
    : undefined;
  if (isExternalRecordingBackend(backend) && mismatched) {
    throw new BadRequestError({
      message: `This account's template stores recordings in ${PAM_RECORDING_BACKEND_DETAILS[backend].name}, so the account can override its ${PAM_RECORDING_BACKEND_DETAILS[backend].locationName}, not an ${PAM_RECORDING_BACKEND_DETAILS[mismatched].name} ${PAM_RECORDING_BACKEND_DETAILS[mismatched].locationName}`
    });
  }

  // A database-backed template still gets its override checked, so it works once the template moves to that store
  const locationBackend = isExternalRecordingBackend(backend) ? backend : overriddenBackends[0];
  if (!locationBackend) return null;
  const location = inheritLocation
    ? getRecordingLocation(locationBackend, settingsOverrides, templateSettings)
    : getOverrideRecordingLocation(locationBackend, settingsOverrides);
  if (!location) return null;

  if (!effectiveConnectionId) {
    throw new BadRequestError({
      message: `${PAM_RECORDING_BACKEND_DETAILS[location.backend].name} recording config requires ${describeRecordingConnectionApps(location.backend)} on the account or template`
    });
  }

  return validateRecordingStorageConfig(deps, effectiveConnectionId, location, ctx);
};

export const mintCorsProbeUrl = async (resolvedConfig: TPamRecordingResolvedConfig): Promise<string | null> => {
  try {
    const probeKey = `${normalizeKeyPrefix(resolvedConfig.keyPrefix)}.cors-probe`;
    const provider = PAM_RECORDING_STORAGE_FACTORY_MAP[resolvedConfig.backend]();
    const { url } = await provider.mintPresignedGet({ config: resolvedConfig, objectKey: probeKey });
    return url;
  } catch {
    return null;
  }
};
