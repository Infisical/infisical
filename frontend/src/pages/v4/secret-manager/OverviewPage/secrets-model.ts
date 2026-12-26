import type { TChannelForm } from "@app/hooks/api/alerts/types";
import type { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import type { WsTag } from "@app/hooks/api/tags/types";

export type ResourceApplyOptions = {
  shouldOverwrite?: boolean;
  quiet?: boolean;
  failureTitle?: string;
  onSecretApplied?: (secret: Secret) => void;
  onMoved?: (resources: Resource[], isHeld: boolean) => void;
  onFolderUpdated?: (folder: Extract<Resource, { kind: "folder" }>) => void;
  knownTags?: readonly WsTag[];
  onApplied?: (outcome: { approvalOnly: boolean }) => void;
};

export type ResourceKind =
  | "folder"
  | "secret"
  | "import"
  | "dynamic"
  | "rotation"
  | "honey"
  | "proxy";
export type ValueState =
  | { status: "present"; value: string }
  | { status: "unreadable" | "loading" }
  | { status: "failed"; message: string };
export type Scope = { project: string; environment: string; path: string };
export type SecretReminder = {
  id?: string;
  repeatDays?: number;
  fromDate?: string;
  nextReminderDate?: string;
  message: string;
  recipients: string[];
};
export type SecretVersion = {
  id?: string;
  version: number;
  value: string;
  createdAt: string;
  actor: string;
  actorType: "user" | "identity" | "platform";
  redacted?: boolean;
  secretValueHidden?: boolean;
};
type ResourceBase = Scope & { id: string; name: string; createdAt: string; updatedAt: string };
export type Secret = ResourceBase & {
  kind: "secret";
  value: ValueState;
  comment: string;
  tags: string[];
  metadata: { key: string; value: string; encrypted: boolean }[];
  version: number;
  override?: string;
  overrideId?: string;
  managedBy?: string;
  honeyToken?: boolean;
  reminder?: SecretReminder;
  skipMultilineEncoding?: boolean;
  versions?: SecretVersion[];
};
export type Resource =
  | Secret
  | (ResourceBase & { kind: "folder"; description: string })
  | (ResourceBase & {
      kind: "import";
      source: Scope;
      sourceProjectName?: string;
      revoked: boolean;
      replicated: boolean;
      position?: number;
      replicationStatus?: "succeeded" | "failed" | "pending";
      replicationDetails?: string;
      lastReplicated?: string;
      replicationRunning?: boolean;
      resyncRequestedAt?: number;
      sourceMissing?: boolean;
      importedCount?: number;
    })
  | (ResourceBase & {
      kind: "dynamic";
      provider: string;
      providerType: string;
      defaultTTL: string;
      maxTTL?: string;
      status?: "failed-deletion" | "deleting";
      statusDetails?: string;
      config?: {
        type: string;
        inputs: unknown;
        usernameTemplate?: string | null;
        metadata?: { key: string; value: string }[];
      };
    })
  | (ResourceBase & {
      kind: "rotation";
      provider: string;
      connection: string;
      connectionId?: string;
      status: "success" | "failed";
      statusDetails?: string;
      autoRotation: boolean;
      description?: string;
      lastRotatedAt: string;
      nextRotationAt?: string;
      managedKeys: string[];
      type?: string;
      rotationInterval?: number;
      rotateAtUtc?: { hours: number; minutes: number };
      parameters?: Record<string, unknown>;
      secretsMapping?: Record<string, string>;
      generatedCredentials?: Record<string, string>[];
      activeIndex?: number;
      failureAlertChannels?: TChannelForm[];
    })
  | (ResourceBase & {
      kind: "honey";
      provider: string;
      type?: HoneyTokenType;
      managedBy?: HoneyTokenManagedBy;
      connectionId?: string;
      openaiProjectId?: string;
      newOpenAIProjectName?: string;
      status: "active" | "triggered" | "revoked" | "unavailable";
      lastCheckError?: string;
      description: string;
      mappedKeys: string[];
      triggerAlertChannels?: TChannelForm[];
      triggerAlertUpdate?: {
        saved?: { id: string; enabled: boolean; channels: TChannelForm[] };
        enabled: boolean;
        channels: TChannelForm[];
      };
    })
  | (ResourceBase & {
      kind: "proxy";
      host: string;
      enabled: boolean;
      lastUsedAt?: string;
      credentials?: {
        role: string;
        secretKey?: string;
        dynamicSecretName?: string;
        dynamicSecretField?: string;
        headerName?: string;
        headerPrefix?: string;
        headerPurpose?: string;
        placeholderKey?: string;
        placeholderValue?: string;
        substitutionSurfaces?: string[];
      }[];
    });
export const environments: { value: string; label: string }[] = [];
export const setEnvironmentOptions = (options: readonly { value: string; label: string }[]) => {
  environments.splice(0, environments.length, ...options);
};
export const resourceKinds: { value: ResourceKind; label: string }[] = [
  { value: "folder", label: "Folders" },
  { value: "secret", label: "Secrets" },
  { value: "import", label: "Imports" },
  { value: "dynamic", label: "Dynamic secrets" },
  { value: "rotation", label: "Secret rotations" },
  { value: "honey", label: "Honey tokens" },
  { value: "proxy", label: "Proxied services" }
];
export const scopeMatches = (resource: Scope, scope: Scope) =>
  resource.project === scope.project &&
  resource.environment === scope.environment &&
  resource.path === scope.path;
export const importName = (
  projectId: string,
  sourceProject: string,
  environment: string,
  path: string
) => `${sourceProject === projectId ? "" : `${sourceProject}:`}${environment}:${path}`;
export const resourceKey = (resource: Pick<Resource, "kind" | "name">) =>
  `${resource.kind}:${resource.name}`;
export const selectionKey = (resource: Pick<Resource, "kind" | "name" | "environment">) =>
  `${resourceKey(resource)}@${resource.environment}`;
export const readableValue = (secret: Secret) =>
  secret.value.status === "present" ? secret.value.value : undefined;
export const versionsOf = (secret: Secret): SecretVersion[] => secret.versions ?? [];
