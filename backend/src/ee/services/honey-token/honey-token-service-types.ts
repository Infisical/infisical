import { z } from "zod";

import type { TQueueServiceFactory } from "@app/queue";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";
import { THoneyTokenTriggeredEvent } from "@app/services/telemetry/telemetry-types";

import type {
  THoneyTokenConfigProvider,
  THoneyTokenConfigServiceFactoryDep
} from "../honey-token-config/honey-token-config-types";
import type { THoneyTokenDALFactory } from "./honey-token-dal";
import { HoneyTokenManagedBy, HoneyTokenType } from "./honey-token-enums";
import {
  THoneyTokenConfigByType,
  THoneyTokenConfigType,
  THoneyTokenCreateInput,
  THoneyTokenDisplayCredentialsByType,
  THoneyTokenTriggerAuditFieldsByType
} from "./honey-token-provider-types";
import type { THoneyTokenServiceFactoryDep } from "./honey-token-service";
import type { THoneyTokenRowConfig } from "./honey-token-types";

export type THoneyTokenProviderHooksDep = Pick<
  THoneyTokenServiceFactoryDep,
  "kmsDataKeyService" | "appConnectionDAL" | "instanceConfigService"
> & {
  honeyTokenDAL: Pick<THoneyTokenDALFactory, "findOneByTokenIdentifier" | "transaction" | "isOpenAIProjectInUse">;
  honeyTokenConfigDAL: Pick<THoneyTokenServiceFactoryDep["honeyTokenConfigDAL"], "findOne">;
  queueService: Pick<TQueueServiceFactory, "queue">;
};

export type THoneyTokenDeploymentStatus = { deployed: boolean; status: string | null };

export type THoneyTokenTriggerSignal = {
  eventName: string;
  eventTime: string;
  sourceIp: string | null;
  region: string | null;
  metadata: unknown;
};

export type THoneyTokenCredentialTarget =
  | { managedBy: HoneyTokenManagedBy.Instance }
  | { managedBy: HoneyTokenManagedBy.Organization; appConnection: TAppConnection };

// Validates an organization-level connection for the token's project. Provided by the service, which owns
// the actor's permission to use it.
export type THoneyTokenGetAppConnection = (connectionId: string) => Promise<TAppConnection>;

export type THoneyTokenTriggerAuthentication =
  | { outcome: "rejected" }
  // Authentic, but for a token Infisical no longer tracks: acknowledged so the sender stops retrying.
  | { outcome: "ignored" }
  | {
      outcome: "accepted";
      honeyToken: NonNullable<Awaited<ReturnType<THoneyTokenDALFactory["findOneByTokenIdentifier"]>>>;
      telemetryProperties: Omit<THoneyTokenTriggeredEvent["properties"], "type">;
    };

export type THoneyTokenProviderHooks = {
  // Throws when the requested configuration cannot be used. orgConnection is set when the credentials live
  // behind the organization's own connection, whose deployment the service verifies. pendingConfig is what
  // createCredentials needs; it runs only once every other check has passed, so nothing is created for a request
  // that fails them.
  prepareCreate: (input: {
    config: THoneyTokenCreateInput["config"];
    orgId: string;
    getAppConnection: THoneyTokenGetAppConnection;
  }) => Promise<{
    target: THoneyTokenCredentialTarget;
    orgConnection: { appConnection: TAppConnection; connectionId: string; encryptedConfig?: Buffer | null } | null;
    pendingConfig?: Record<string, unknown>;
  }>;
  getRevokeTarget: (input: {
    honeyToken: { config?: unknown };
    orgId: string;
    getAppConnection: THoneyTokenGetAppConnection;
  }) => Promise<THoneyTokenCredentialTarget>;
  // Only providers that push their events to Infisical authenticate them.
  authenticateTrigger?: (input: {
    tokenIdentifier: string;
    timestamp: string;
    signatureHash: string;
    rawBody: string;
  }) => Promise<THoneyTokenTriggerAuthentication>;
  // providerConfig is what the token stores besides target.managedBy.
  createCredentials: (
    target: THoneyTokenCredentialTarget,
    pendingConfig?: Record<string, unknown>
  ) => Promise<{
    credentials: Record<string, string>;
    tokenIdentifier: string;
    providerConfig?: Omit<THoneyTokenRowConfig, "managedBy">;
  }>;
  revokeCredentials: (input: {
    target: THoneyTokenCredentialTarget;
    credentials: Record<string, string>;
    config: THoneyTokenRowConfig;
  }) => Promise<void>;
  verifyDeployment?: (input: {
    appConnection: TAppConnection;
    orgId: string;
    encryptedConfig?: Buffer | null;
    connectionId: string;
  }) => Promise<THoneyTokenDeploymentStatus>;
  getCredentialsForDisplay: (input: {
    encryptedCredentials: Buffer;
    projectId: string;
  }) => Promise<Record<string, string>>;
};

export type THoneyTokenTriggerFacts = {
  honeyTokenName: string;
  eventName: string;
  sourceIp?: string | null;
  region?: string | null;
};

// How a trigger reads in the in-app notification, alerts, Slack and Teams, and the audit log. details holds only
// the provider's own fields; the honey token, location, action and times are added by the caller.
export type THoneyTokenTriggerDescription<T extends HoneyTokenType = HoneyTokenType> = {
  message: string;
  details: { label: string; value: string }[];
  auditFields: THoneyTokenTriggerAuditFieldsByType[T];
};

export type THoneyTokenProviderDefinition<T extends HoneyTokenType = HoneyTokenType> = {
  type: T;
  name: string;
  connectionApp: AppConnection;
  // False for a provider that reports only a token's first use, since a reset token could never trip again.
  supportsReset: boolean;
  // When set, secretsMapping may only name these credential fields, so internal ones never become secrets.
  mappableCredentialFields?: string[];
  describeTrigger: (facts: THoneyTokenTriggerFacts) => THoneyTokenTriggerDescription<T>;
  // What a token of this type stores in its config column, checked when the token is written.
  rowConfigSchema: z.ZodType<THoneyTokenRowConfig>;
  configSchema?: T extends THoneyTokenConfigType ? z.ZodType<THoneyTokenConfigByType[T], z.ZodTypeDef, unknown> : never;
  credentialsResponseSchema: z.ZodType<{
    type: T;
    credentials: THoneyTokenDisplayCredentialsByType[T];
  }>;
  serviceHooksFactory: (deps: THoneyTokenProviderHooksDep) => THoneyTokenProviderHooks;
  // Only providers with organization-level settings have one.
  configProviderFactory?: T extends THoneyTokenConfigType
    ? (deps: THoneyTokenConfigServiceFactoryDep) => THoneyTokenConfigProvider<T>
    : never;
  registerRouter?: (server: FastifyZodProvider) => Promise<void>;
};
