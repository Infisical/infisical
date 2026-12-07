import RE2 from "re2";
import { z } from "zod";

import { AccessScope, IdentityAuthMethod, ProjectType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  ALERT_SCAN_LEAD_DAYS,
  ALERT_SCAN_LEAD_INTERVAL,
  AlertPermissionAction,
  AlertTriggerType,
  DEFAULT_DEDUP_WINDOW_HOURS,
  expirySeverity,
  formatUtcDate,
  humanizeDays,
  MAX_DEDUP_WINDOW_HOURS,
  parseAlertEventPayload,
  type TAlertContext,
  type TAlertEventDefinition,
  type TAlertPayload,
  type TAlertPermissionInput,
  type TAlertRecipientPolicy,
  type TEventAlertProvider,
  type TFindEventTargetsInput,
  type TFindScheduledTargetsInput,
  type TScheduledAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  type TProjectPermissionService,
  type TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { type TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  IdentityAuthMethodChange,
  IdentityAuthMethodChangePayloadSchema
} from "../../models/identity-events";
import { TCredentialAlertStore, TExpiringClientSecret, TExpiringTokenAuthToken } from "../dependencies";
import { IdentityDirectory } from "../helpers/identity-directory";

export const IDENTITY_AUTHENTICATION_EXPIRY_EVENT = "identity.authentication.expiry";

const IdentityAuthMethodChangeConditionSchema = z.object({}).nullish();

const IDENTITY_AUTH_METHOD_LABELS: Record<IdentityAuthMethod, string> = {
  [IdentityAuthMethod.TOKEN_AUTH]: "Token Auth",
  [IdentityAuthMethod.UNIVERSAL_AUTH]: "Universal Auth",
  [IdentityAuthMethod.KUBERNETES_AUTH]: "Kubernetes Auth",
  [IdentityAuthMethod.GCP_AUTH]: "GCP Auth",
  [IdentityAuthMethod.ALICLOUD_AUTH]: "Alibaba Cloud Auth",
  [IdentityAuthMethod.AWS_AUTH]: "AWS Auth",
  [IdentityAuthMethod.AZURE_AUTH]: "Azure Auth",
  [IdentityAuthMethod.TLS_CERT_AUTH]: "TLS Certificate Auth",
  [IdentityAuthMethod.OCI_AUTH]: "OCI Auth",
  [IdentityAuthMethod.OIDC_AUTH]: "OIDC Auth",
  [IdentityAuthMethod.JWT_AUTH]: "JWT Auth",
  [IdentityAuthMethod.LDAP_AUTH]: "LDAP Auth",
  [IdentityAuthMethod.SPIFFE_AUTH]: "SPIFFE Auth"
};

const AUTH_METHOD_CHANGE_LABEL: Record<IdentityAuthMethodChange, string> = {
  [IdentityAuthMethodChange.Added]: "Added",
  [IdentityAuthMethodChange.Updated]: "Updated",
  [IdentityAuthMethodChange.Removed]: "Removed",
  [IdentityAuthMethodChange.CredentialAdded]: "Credential Added",
  [IdentityAuthMethodChange.CredentialUpdated]: "Credential Updated",
  [IdentityAuthMethodChange.CredentialRevoked]: "Credential Revoked"
};

const AUTH_METHOD_CHANGE_VERB: Record<IdentityAuthMethodChange, string> = {
  [IdentityAuthMethodChange.Added]: "was added to",
  [IdentityAuthMethodChange.Updated]: "was updated on",
  [IdentityAuthMethodChange.Removed]: "was removed from",
  [IdentityAuthMethodChange.CredentialAdded]: "was added to",
  [IdentityAuthMethodChange.CredentialUpdated]: "was updated on",
  [IdentityAuthMethodChange.CredentialRevoked]: "was revoked from"
};

const CREDENTIAL_KIND_LABEL: Partial<Record<IdentityAuthMethod, string>> = {
  [IdentityAuthMethod.UNIVERSAL_AUTH]: "client secret",
  [IdentityAuthMethod.TOKEN_AUTH]: "token"
};

const ACTOR_TYPE_LABEL: Partial<Record<ActorType, string>> = {
  [ActorType.USER]: "user",
  [ActorType.IDENTITY]: "machine identity",
  [ActorType.PLATFORM]: "Infisical",
  [ActorType.SCIM_CLIENT]: "SCIM client"
};

const alertBeforeRegex = new RE2("^\\d+d$");
const MIN_ALERT_BEFORE_DAYS = 1;
const MAX_ALERT_BEFORE_DAYS = 90;

const alertBeforeDays = (alertBefore: string): number => parseInt(alertBefore.slice(0, -1), 10);

const isValidAlertBefore = (alertBefore: string): boolean => {
  if (!alertBeforeRegex.test(alertBefore)) return false;
  const days = alertBeforeDays(alertBefore);
  return days >= MIN_ALERT_BEFORE_DAYS && days <= MAX_ALERT_BEFORE_DAYS;
};

const IdentityCredentialConditionSchema = z.object({
  alertBefore: z
    .string()
    .refine(
      isValidAlertBefore,
      `Must be a whole number of days from ${MIN_ALERT_BEFORE_DAYS}d to ${MAX_ALERT_BEFORE_DAYS}d, e.g. '30d'`
    ),
  dailyReminder: z.boolean().optional()
});

const DAILY_REPEAT_DEDUP_WINDOW_HOURS = 20;

type TExpiringCredentialTarget =
  | ({ kind: "expiring-credential"; credentialType: "ua-client-secret" } & TExpiringClientSecret)
  | ({ kind: "expiring-credential"; credentialType: "token-auth-token" } & TExpiringTokenAuthToken);

type TAuthMethodChangeTarget = {
  kind: "auth-method-change";
  identityId: string;
  identityName: string;
  authMethod: IdentityAuthMethod;
  change: IdentityAuthMethodChange;
  actorLabel: string;
  changedAt: Date;
  credentialId?: string;
  credentialName?: string;
};

export type TIdentityCredentialTarget = TExpiringCredentialTarget | TAuthMethodChangeTarget;

const CREDENTIAL_TYPE_LABEL: Record<TExpiringCredentialTarget["credentialType"], string> = {
  "ua-client-secret": "Universal Auth Client Secret",
  "token-auth-token": "Token Auth Access Token"
};

const isCredentialChange = (change: IdentityAuthMethodChange): boolean =>
  change === IdentityAuthMethodChange.CredentialAdded ||
  change === IdentityAuthMethodChange.CredentialUpdated ||
  change === IdentityAuthMethodChange.CredentialRevoked;

const describeSubject = (target: TAuthMethodChangeTarget): string => {
  const method = IDENTITY_AUTH_METHOD_LABELS[target.authMethod];
  if (!isCredentialChange(target.change)) return method;
  const kind = CREDENTIAL_KIND_LABEL[target.authMethod] ?? "credential";
  return target.credentialName ? `${method} ${kind} '${target.credentialName}'` : `${method} ${kind}`;
};

const credentialName = (target: TExpiringCredentialTarget): string =>
  target.credentialType === "ua-client-secret"
    ? target.description || target.clientSecretPrefix
    : target.name || target.id;

const projectBaseUrl = (siteUrl: string | undefined, orgId: string, projectType: string, projectId: string): string => {
  switch (projectType) {
    case ProjectType.SecretManager:
      return `${siteUrl}/organizations/${orgId}/projects/secret-management/${projectId}`;
    case ProjectType.PAM:
      return `${siteUrl}/organizations/${orgId}/pam`;
    default:
      return `${siteUrl}/organizations/${orgId}/projects/${projectType}/${projectId}`;
  }
};

const buildAlertBlock = (alert: TAlertContext, viewUrl: string, condition?: string): TAlertPayload["alert"] => ({
  id: alert.id,
  name: alert.name,
  orgId: alert.orgId,
  ...(alert.projectId ? { projectId: alert.projectId } : {}),
  resourceType: alert.resourceType,
  ...(condition ? { condition } : {}),
  viewUrl
});

const buildAuthMethodChangePayload = (
  alert: TAlertContext,
  targets: TAuthMethodChangeTarget[],
  viewUrl: string,
  targetId: (target: TIdentityCredentialTarget) => string
): TAlertPayload => {
  const [first] = targets;
  const summary =
    targets.length === 1
      ? `${describeSubject(first)} ${AUTH_METHOD_CHANGE_VERB[first.change]} machine identity '${first.identityName}'`
      : `${targets.length} machine identity auth method changes`;

  return {
    alert: buildAlertBlock(alert, viewUrl),
    eventKey: IDENTITY_AUTH_METHOD_CHANGED_EVENT,
    eventLabel: "Auth Method Change",
    webhookType: "com.infisical.identity.authentication.auth-method-changed",
    resourceKind: "Machine Identity Authentication",
    resourceOwnerKind: "Machine Identity",
    severity: "warning",
    summary,
    items: targets.map((target) => ({
      id: targetId(target),
      title: target.identityName,
      fields: [
        { label: "Auth Method", value: IDENTITY_AUTH_METHOD_LABELS[target.authMethod] },
        { label: "Change", value: AUTH_METHOD_CHANGE_LABEL[target.change] },
        ...(target.credentialName ? [{ label: "Credential", value: target.credentialName }] : []),
        { label: "Changed By", value: target.actorLabel },
        { label: "Changed At", value: formatUtcDate(target.changedAt) }
      ]
    }))
  };
};

const buildExpiryPayload = (
  alert: TAlertContext,
  targets: TExpiringCredentialTarget[],
  viewUrl: string,
  targetId: (target: TIdentityCredentialTarget) => string
): TAlertPayload => {
  const alertBefore = (alert.condition as { alertBefore?: string } | null)?.alertBefore;

  return {
    alert: buildAlertBlock(alert, viewUrl, alertBefore),
    eventKey: IDENTITY_AUTHENTICATION_EXPIRY_EVENT,
    eventLabel: "Expiration",
    webhookType: "com.infisical.identity.authentication.expiration",
    resourceKind: "Machine Identity Authentication",
    resourceOwnerKind: "Machine Identity",
    severity: expirySeverity(targets.map((target) => target.expiresAt)),
    summary: alertBefore
      ? `${targets.length} machine identity authentication(s) expiring within ${humanizeDays(alertBeforeDays(alertBefore))}`
      : `${targets.length} machine identity authentication(s) expiring`,
    items: targets.map((target) => ({
      id: targetId(target),
      title: target.identityName,
      fields: [
        { label: "Secret Name", value: credentialName(target) },
        { label: "Secret Type", value: CREDENTIAL_TYPE_LABEL[target.credentialType] },
        { label: "Expires", value: formatUtcDate(target.expiresAt) }
      ]
    }))
  };
};

export type TIdentityCredentialAlertProviderDeps = {
  credentialAlertStore: TCredentialAlertStore;
  identityDirectory: Pick<IdentityDirectory, "findOrgMemberIdentity">;
  membershipService: Pick<TMembershipService, "hasDirectMembershipInProject" | "listDirectIdentityIds">;
  projectsService: Pick<TProjectsService, "findIncludingDeleted">;
  userService: Pick<TUserService, "findUser">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  config: { siteUrl?: string };
};

// What Alerting needs to send identity credential expiry (a scheduled scan of Universal Auth client secrets and Token
// Auth tokens) and auth method changes (the event AuthMethodAdminService.runChange emits).
export class IdentityCredentialAlertProvider
  implements TScheduledAlertProvider<TIdentityCredentialTarget>, TEventAlertProvider<TIdentityCredentialTarget>
{
  readonly resourceType = IDENTITY_AUTHENTICATION_RESOURCE_TYPE;

  readonly events: TAlertEventDefinition[] = [
    {
      key: IDENTITY_AUTHENTICATION_EXPIRY_EVENT,
      triggerType: AlertTriggerType.Scheduled,
      conditionSchema: IdentityCredentialConditionSchema
    },
    {
      key: IDENTITY_AUTH_METHOD_CHANGED_EVENT,
      triggerType: AlertTriggerType.Event,
      conditionSchema: IdentityAuthMethodChangeConditionSchema
    }
  ];

  readonly recipientPolicy: TAlertRecipientPolicy = { allowProjectAdmins: true };

  constructor(private readonly deps: TIdentityCredentialAlertProviderDeps) {}

  async buildViewUrl(alert: TAlertContext): Promise<string> {
    const { siteUrl } = this.deps.config;
    if (alert.projectId) {
      const project = await this.deps.projectsService.findIncludingDeleted(alert.projectId);
      if (project) {
        const base = projectBaseUrl(siteUrl, alert.orgId, project.type, alert.projectId);
        return alert.resourceId
          ? `${base}/identities/${alert.resourceId}`
          : `${base}/access-management?selectedTab=identities`;
      }
    }

    return alert.resourceId
      ? `${siteUrl}/organizations/${alert.orgId}/identities/${alert.resourceId}`
      : `${siteUrl}/organizations/${alert.orgId}/access-management?selectedTab=identities`;
  }

  async findScheduledTargets(input: TFindScheduledTargetsInput): Promise<TIdentityCredentialTarget[]> {
    const { alertBefore } = IdentityCredentialConditionSchema.parse(input.condition);
    const scan = {
      orgId: input.orgId,
      projectId: input.projectId,
      identityId: input.resourceId,
      alertBeforeInterval: `${alertBeforeDays(alertBefore)} days`,
      leadInterval: ALERT_SCAN_LEAD_INTERVAL,
      asOf: input.asOf
    };

    const [allClientSecrets, allTokenAuthTokens] = await Promise.all([
      this.deps.credentialAlertStore.findExpiringClientSecrets(scan),
      this.deps.credentialAlertStore.findExpiringTokenAuthTokens(scan)
    ]);
    const members = await this.$membersInScope(
      input.orgId,
      input.projectId,
      [...allClientSecrets, ...allTokenAuthTokens].map((credential) => credential.identityId)
    );
    const clientSecrets = allClientSecrets.filter((secret) => members.has(secret.identityId));
    const tokenAuthTokens = allTokenAuthTokens.filter((token) => members.has(token.identityId));

    const targets: TExpiringCredentialTarget[] = [
      ...clientSecrets.map((secret) => ({
        kind: "expiring-credential" as const,
        credentialType: "ua-client-secret" as const,
        ...secret
      })),
      ...tokenAuthTokens.map((token) => ({
        kind: "expiring-credential" as const,
        credentialType: "token-auth-token" as const,
        ...token
      }))
    ];
    return targets.sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime());
  }

  // Identities with a row of their own in the org and, for a project alert, in the project, whatever its state or roles.
  private async $membersInScope(orgId: string, projectId: string | null | undefined, identityIds: string[]) {
    const unique = [...new Set(identityIds)];
    if (!unique.length) return new Set<string>();
    const [inOrg, inProject] = await Promise.all([
      this.deps.membershipService.listDirectIdentityIds(
        { scope: AccessScope.Organization, orgId },
        { identityIds: unique }
      ),
      projectId
        ? this.deps.membershipService.listDirectIdentityIds(
            { scope: AccessScope.Project, orgId, projectId },
            { identityIds: unique }
          )
        : null
    ]);
    return new Set(unique.filter((id) => inOrg.has(id) && (!inProject || inProject.has(id))));
  }

  async findEventTargets(input: TFindEventTargetsInput): Promise<TIdentityCredentialTarget[]> {
    if (input.eventType !== IDENTITY_AUTH_METHOD_CHANGED_EVENT) return [];

    const change = parseAlertEventPayload(
      IdentityAuthMethodChangePayloadSchema,
      IDENTITY_AUTH_METHOD_CHANGED_EVENT,
      input.payload
    );
    const identities = await this.deps.credentialAlertStore.listIdentityNames({
      identityIds: input.targetIds,
      orgId: input.orgId
    });
    if (identities.length === 0) return [];

    const actorLabel = await this.$resolveActorLabel(input.orgId, change.actorType, change.actorId);
    return identities.map((identity) => ({
      kind: "auth-method-change" as const,
      identityId: identity.id,
      identityName: identity.name,
      authMethod: change.authMethod,
      change: change.change,
      actorLabel,
      changedAt: change.changedAt,
      ...(change.credentialId ? { credentialId: change.credentialId } : {}),
      ...(change.credentialName ? { credentialName: change.credentialName } : {})
    }));
  }

  buildPayload(alert: TAlertContext, targets: TIdentityCredentialTarget[], viewUrl: string): TAlertPayload {
    const targetId = (target: TIdentityCredentialTarget) => this.targetId(target);
    if (alert.eventType === IDENTITY_AUTH_METHOD_CHANGED_EVENT) {
      return buildAuthMethodChangePayload(
        alert,
        targets.filter((target): target is TAuthMethodChangeTarget => target.kind === "auth-method-change"),
        viewUrl,
        targetId
      );
    }
    return buildExpiryPayload(
      alert,
      targets.filter((target): target is TExpiringCredentialTarget => target.kind === "expiring-credential"),
      viewUrl,
      targetId
    );
  }

  // eslint-disable-next-line class-methods-use-this
  targetId(target: TIdentityCredentialTarget): string {
    return target.kind === "auth-method-change"
      ? [
          "auth-method-change",
          target.identityId,
          target.authMethod,
          target.change,
          ...(target.credentialId ? [target.credentialId] : [])
        ].join(":")
      : `${target.credentialType}:${target.id}`;
  }

  // eslint-disable-next-line class-methods-use-this
  dedupWindowHours(condition: unknown): number {
    const parsed = IdentityCredentialConditionSchema.safeParse(condition);
    if (!parsed.success) return DEFAULT_DEDUP_WINDOW_HOURS;
    if (parsed.data.dailyReminder) return DAILY_REPEAT_DEDUP_WINDOW_HOURS;
    return Math.min(
      MAX_DEDUP_WINDOW_HOURS,
      Math.max(DEFAULT_DEDUP_WINDOW_HOURS, (alertBeforeDays(parsed.data.alertBefore) + ALERT_SCAN_LEAD_DAYS) * 24)
    );
  }

  async assertPermission(input: TAlertPermissionInput): Promise<void> {
    const isRead = input.action === AlertPermissionAction.Read;
    const isDelete = input.action === AlertPermissionAction.Delete;

    if (input.projectId) {
      const projectActions = (() => {
        if (isRead) return [ProjectPermissionIdentityActions.Read];
        if (isDelete) return [ProjectPermissionIdentityActions.Edit];
        return [ProjectPermissionIdentityActions.Edit, ProjectPermissionIdentityActions.Read];
      })();
      const permission = await this.deps.projectPermissionService.getProjectPermission({
        actor: input.actor,
        projectId: input.projectId
      });

      for (const action of projectActions) {
        if (input.resourceId) {
          permission.assert({
            action,
            subject: ProjectPermissionSub.Identity,
            fields: { identityId: input.resourceId }
          });
        } else {
          permission.assert({ action, subject: ProjectPermissionSub.Identity });
          const hasProjectWideGrant = permission
            .toAbility()
            .rulesFor(action, ProjectPermissionSub.Identity)
            .some((rule) => !rule.inverted && !rule.conditions);
          if (!hasProjectWideGrant) {
            throw new PermissionDeniedError({
              message:
                "Project-wide identity permission is required to manage an alert that is not bound to a specific identity"
            });
          }
        }
      }
      return;
    }

    const orgActions = (() => {
      if (isRead) return [OrgPermissionIdentityActions.Read];
      if (isDelete) return [OrgPermissionIdentityActions.Edit];
      return [OrgPermissionIdentityActions.Edit, OrgPermissionIdentityActions.Read];
    })();
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor: input.actor,
      orgId: input.orgId
    });
    for (const action of orgActions) {
      permission.assert({ action, subject: OrgPermissionSubjects.Identity });
    }
  }

  async assertResourceInScope(input: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> {
    if (!input.resourceId) return;

    const member = await this.deps.identityDirectory.findOrgMemberIdentity({
      identityId: input.resourceId,
      orgId: input.orgId
    });
    if (!member) {
      throw new EntityNotFoundError({ message: `Identity '${input.resourceId}' was not found in this organization` });
    }

    const { identity } = member;
    if (identity.orgId !== input.orgId) {
      throw new PermissionDeniedError({
        message: `Identity '${input.resourceId}' belongs to the parent organization. Create this alert in that organization, where the identity's authentication is managed.`
      });
    }

    if (identity.projectId && identity.projectId !== input.projectId) {
      throw new PermissionDeniedError({
        message: `Identity '${input.resourceId}' belongs to a project. Create this alert within that project so its identity permissions are enforced.`
      });
    }

    if (input.projectId) {
      const inProject = await this.deps.membershipService.hasDirectMembershipInProject({
        orgId: input.orgId,
        projectId: input.projectId,
        actor: Actor.identity(input.resourceId)
      });
      if (!inProject) {
        throw new EntityNotFoundError({ message: `Identity '${input.resourceId}' is not a member of this project` });
      }
    }
  }

  async getResourceNames({ orgId, resourceIds }: { orgId: string; resourceIds: string[] }) {
    const identities = await this.deps.credentialAlertStore.listIdentityNames({ identityIds: resourceIds, orgId });
    return new Map(identities.map((identity) => [identity.id, identity.name]));
  }

  private async $resolveActorLabel(orgId: string, actorType: ActorType, actorId?: string): Promise<string> {
    const typeLabel = ACTOR_TYPE_LABEL[actorType] ?? actorType;
    if (!actorId) return typeLabel;

    if (actorType === ActorType.USER) {
      const user = await this.deps.userService.findUser(actorId, { readFrom: ReadFrom.Primary });
      return user ? `${user.email ?? user.username} (user)` : typeLabel;
    }
    if (actorType === ActorType.IDENTITY) {
      const [identity] = await this.deps.credentialAlertStore.listIdentityNames({ identityIds: [actorId], orgId });
      return identity ? `${identity.name} (machine identity)` : typeLabel;
    }
    return typeLabel;
  }
}
