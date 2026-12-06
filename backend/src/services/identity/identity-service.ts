import { AccessScope } from "@app/db/schemas";
import { Membership } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { TActorInput } from "@app/lib/types";

import { TMembershipIdentityDALFactory } from "../membership-identity/membership-identity-dal";
import { TMembershipIdentityServiceFactory } from "../membership-identity/membership-identity-service";
import { validateIdentityUpdateForSuperAdminPrivileges } from "../super-admin/super-admin-fns";

export type TDeleteIdentityDTO = {
  id: string;
  isActorSuperAdmin?: boolean;
} & TActorInput;

type TIdentityServiceFactoryDep = {
  membershipIdentityDAL: Pick<TMembershipIdentityDALFactory, "getIdentityById">;
  membershipIdentityService: Pick<TMembershipIdentityServiceFactory, "removeIdentityFromOrg">;
  orgPermissionService: TOrgPermissionService;
  usageMeteringService: TUsageMeteringService;
  instanceConfigService: TInstanceConfigService;
  machineIdentityService: Pick<TIdentityService, "deleteOwnedOrgIdentity" | "findById">;
};

export type TIdentityServiceFactory = ReturnType<typeof identityServiceFactory>;

// Org identity CRUD lives in the Machine Identities domain. What stays here is the v1 delete, which removes
// a parent org's identity from a sub-org through Organization membership instead of deleting it.
export const identityServiceFactory = ({
  orgPermissionService,
  usageMeteringService,
  instanceConfigService,
  membershipIdentityDAL,
  membershipIdentityService,
  machineIdentityService
}: TIdentityServiceFactoryDep) => {
  const deleteIdentity = async ({ actor, id, isActorSuperAdmin }: TDeleteIdentityDTO) => {
    const identity = await requestMemoize(requestMemoKeys.identityFindById(id), async () =>
      (await machineIdentityService.findById(id))?.toJSON()
    );
    if (identity?.orgId === actor.org.id) {
      return machineIdentityService.deleteOwnedOrgIdentity({ actor, identityId: id });
    }

    const identityOrgMembership = await membershipIdentityDAL.getIdentityById({
      scopeData: {
        scope: AccessScope.Organization,
        orgId: actor.org.id
      },
      identityId: id
    });
    if (!identityOrgMembership || !identity) {
      throw new NotFoundError({ message: `Failed to find identity with id ${id}` });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: identityOrgMembership.scopeOrgId });

    permission.assert({ action: OrgPermissionIdentityActions.Delete, subject: OrgPermissionSubjects.Identity });

    const targetRoles = Membership.boundedSlugsOf(identityOrgMembership.roles);
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held: targetPermissions,
      message: "Failed to remove a more privileged identity from the organization"
    });

    await validateIdentityUpdateForSuperAdminPrivileges(instanceConfigService, id, isActorSuperAdmin);

    if (identityOrgMembership.identity.projectId) {
      throw new BadRequestError({ message: `Identity is managed by project` });
    }

    await membershipIdentityService.removeIdentityFromOrg({ identityId: id, orgId: actor.org.id });

    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.Identities);
    // Removing the identity from the org cascades its project and group memberships, so the secret-manager and
    // PAM identity meters change too.
    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.SecretIdentities);
    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.PamIdentities);
    return { ...identity, orgId: identityOrgMembership.scopeOrgId };
  };

  return { deleteIdentity };
};
