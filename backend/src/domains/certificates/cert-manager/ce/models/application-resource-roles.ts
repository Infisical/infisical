import { ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Grant, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TResourceRoles
} from "@app/domains/platform/projects/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import {
  applicationAdminPermissions,
  applicationAuditorPermissions,
  ApplicationCertificatePermissionActions,
  ApplicationEnrollmentPermissionActions,
  applicationOperatorPermissions,
  ApplicationPermissionActions,
  ApplicationPermissionSet,
  ApplicationPermissionSub,
  ApplicationPkiSyncPermissionActions,
  projectAdminApplicationFallbackPermissions
} from "./permissions/application-roles";

type TApplicationRule = TPermissionRule<ApplicationPermissionSet>;

export class ApplicationRoles implements TResourceRoles<ApplicationPermissionSet> {
  readonly resourceType = ResourceType.CertificateApplication;

  private readonly builtInRoles = new Map<string, TApplicationRule[]>([
    [ResourceMembershipRole.Admin, applicationAdminPermissions],
    [ResourceMembershipRole.Operator, applicationOperatorPermissions],
    [ResourceMembershipRole.Auditor, applicationAuditorPermissions]
  ]);

  private readonly adminRules = projectAdminApplicationFallbackPermissions;

  readonly oauthScopeRules = {
    [OauthScope.CertificateManagerRead]: [
      { subject: ApplicationPermissionSub.Application, actions: [ApplicationPermissionActions.Read] },
      { subject: ApplicationPermissionSub.Certificates, actions: [ApplicationCertificatePermissionActions.Read] },
      { subject: ApplicationPermissionSub.PkiSyncs, actions: [ApplicationPkiSyncPermissionActions.Read] }
    ],
    [OauthScope.CertificateManagerWrite]: [
      {
        subject: ApplicationPermissionSub.Application,
        actions: [ApplicationPermissionActions.Edit, ApplicationPermissionActions.Delete]
      },
      {
        subject: ApplicationPermissionSub.ApplicationEnrollment,
        actions: [ApplicationEnrollmentPermissionActions.Edit]
      },
      {
        subject: ApplicationPermissionSub.Certificates,
        actions: [
          ApplicationCertificatePermissionActions.Create,
          ApplicationCertificatePermissionActions.Edit,
          ApplicationCertificatePermissionActions.Delete,
          ApplicationCertificatePermissionActions.RequestRevocation,
          ApplicationCertificatePermissionActions.RequestDeletion,
          ApplicationCertificatePermissionActions.ReadPrivateKey
        ]
      },
      {
        subject: ProjectPermissionSub.CertificateProfiles,
        actions: [ProjectPermissionCertificateProfileActions.IssueCert]
      },
      {
        subject: ApplicationPermissionSub.PkiSyncs,
        actions: [
          ApplicationPkiSyncPermissionActions.Create,
          ApplicationPkiSyncPermissionActions.Delete,
          ApplicationPkiSyncPermissionActions.SetTargetHost
        ]
      }
    ]
  };

  rulesFor(grant: Grant): TApplicationRule[] {
    if (grant.isCustom()) {
      throw new RuleViolationError({ message: "Custom resource-level roles are not supported yet" });
    }
    const slug = grant.builtInSlug() as string;
    const rules = this.builtInRoles.get(slug);
    if (!rules) {
      throw new EntityNotFoundError({
        name: "ApplicationRoleInvalid",
        message: `Application role '${slug}' not found`
      });
    }
    return rules;
  }

  projectAdminRules(): TApplicationRule[] {
    return this.adminRules;
  }
}
