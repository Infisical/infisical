import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { extractPrincipalArnEntity } from "@app/lib/credential-checks/aws";
import { logger } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { AwsAuth } from "../../models/aws-auth";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient, TManagedIdentity } from "../dependencies";
import { TAwsAuthService, TAwsAuthSettingsInput, TAwsAuthStore, TAwsAuthWithOrg, TAwsStsClient } from "./dependencies";

export type TAwsAuthServiceDeps = {
  awsAuthStore: Pick<TAwsAuthStore, "findByIdentityId">;
  awsStsClient: TAwsStsClient;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.AWS_AUTH;

// AWS Auth: a caller proves an IAM principal with a signed sts:GetCallerIdentity request.
export class AwsAuthService implements TAwsAuthService {
  constructor(private readonly deps: TAwsAuthServiceDeps) {}

  async login({
    identityId,
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders,
    organizationSlug,
    client
  }: {
    identityId: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const awsAuth = await this.deps.awsAuthStore.findByIdentityId(identityId);
    if (!awsAuth) {
      throw new EntityNotFoundError({ message: "AWS auth method not found for identity, did you configure AWS auth?" });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: awsAuth.policy,
      client,
      verify: async ({ identity }) => {
        if (!awsAuth.hasTrustBinding()) {
          logger.warn(`AWS Auth Login: identity has no trust binding, allowing [identity-id=${identity.id}]`);
        }
        const caller = await this.deps.awsStsClient.getCallerIdentity({
          iamHttpRequestMethod,
          iamRequestBody,
          iamRequestHeaders
        });
        const refusal = awsAuth.findCallerRefusal(caller);
        if (refusal) {
          if (refusal.principalArn) {
            logger.warn(
              `AWS Auth Login: AWS principal ARN not allowed [principal-arn=${refusal.principalArn}] [raw-arn=${caller.arn}] [identity-id=${identity.id}]`
            );
          }
          throw new AuthenticationRefusedError({
            message: refusal.message,
            details: {
              reasonCode: refusal.reasonCode,
              identityId: identity.id,
              orgId: identity.orgId,
              identityName: identity.name
            }
          });
        }

        const arnEntity = extractPrincipalArnEntity(caller.arn);
        return {
          identityAuth: {
            aws: {
              accountId: caller.accountId,
              arn: caller.arn,
              userId: caller.userId,
              partition: arnEntity.Partition,
              service: arnEntity.Service,
              resourceType: arnEntity.Type,
              resourceName: arnEntity.FriendlyName
            }
          }
        };
      }
    });
    return { ...issued, awsAuth: awsAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    stsEndpoint,
    allowedPrincipalArns,
    allowedAccountIds,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TAwsAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add aws auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add AWS Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const awsAuth = AwsAuth.create({ identityId, policy, stsEndpoint, allowedPrincipalArns, allowedAccountIds });

    const stored = await authMethodAdminService.runChange(
      this.change(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.awsAuthStore.insert(awsAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    stsEndpoint,
    allowedPrincipalArns,
    allowedAccountIds,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TAwsAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update aws auth of identity with more privileged role"
    });
    const awsAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.awsAuthStore.findByIdentityId(identityId)
      : null;
    if (!awsAuth) throw new EntityNotFoundError({ message: "The identity does not have AWS Auth attached" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: awsAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl }
    });
    awsAuth.update({ stsEndpoint, allowedPrincipalArns, allowedAccountIds }, policy);

    const stored = await authMethodAdminService.runChange(
      this.change(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.awsAuthStore.update(awsAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const awsAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.awsAuthStore.findByIdentityId(identityId)
      : null;
    if (!awsAuth) throw new RuleViolationError({ message: "The identity does not have AWS Auth attached" });
    return { ...awsAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke aws auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have aws auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      this.change(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.awsAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have aws auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  // eslint-disable-next-line class-methods-use-this
  private change(managed: TManagedIdentity, actor: TActorContext, change: IdentityAuthMethodChange) {
    return { identity: managed.identity, orgId: managed.orgId, authMethod: AUTH_METHOD, change, actor };
  }
}
