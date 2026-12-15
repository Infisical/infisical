import { AccessScope } from "@app/db/schemas";
import { Membership } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { InternalServerError } from "@app/lib/errors";
import { TMembershipIdentityDALFactory } from "@app/services/membership-identity/membership-identity-dal";

import { TIdentityV2Factory } from "../identity-types";

type TOrgIdentityFactoryDep = {
  orgPermissionService: TOrgPermissionService;
  membershipIdentityDAL: Pick<TMembershipIdentityDALFactory, "getIdentityById">;
};

export const newOrgIdentityFactory = ({
  orgPermissionService,
  membershipIdentityDAL
}: TOrgIdentityFactoryDep): TIdentityV2Factory => {
  const getScopeField: TIdentityV2Factory["getScopeField"] = (scopeData) => {
    if (scopeData.scope === AccessScope.Organization) {
      return { key: "orgId" as const, value: scopeData.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const onCreateIdentityGuard: TIdentityV2Factory["onCreateIdentityGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionIdentityActions.Create, subject: OrgPermissionSubjects.Identity });
  };

  const onUpdateIdentityGuard: TIdentityV2Factory["onUpdateIdentityGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionIdentityActions.Edit, subject: OrgPermissionSubjects.Identity });
  };

  const onSetIdentityDisabledGuard: TIdentityV2Factory["onSetIdentityDisabledGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });

    const targetMembership = await membershipIdentityDAL.getIdentityById({
      scopeData: dto.scopeData,
      identityId: dto.selector.identityId
    });
    const targetRoles = targetMembership ? Membership.boundedSlugsOf(targetMembership.roles) : [];
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: dto.actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Edit,
      subject: OrgPermissionSubjects.Identity,
      held: targetPermissions,
      message: "Failed to disable or enable a more privileged identity"
    });
  };

  const onDeleteIdentityGuard: TIdentityV2Factory["onDeleteIdentityGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionIdentityActions.Delete, subject: OrgPermissionSubjects.Identity });

    const targetMembership = await membershipIdentityDAL.getIdentityById({
      scopeData: dto.scopeData,
      identityId: dto.selector.identityId
    });
    const targetRoles = targetMembership ? Membership.boundedSlugsOf(targetMembership.roles) : [];
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: dto.actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held: targetPermissions,
      message: "Failed to remove a more privileged identity from the organization"
    });
  };

  const onListIdentityGuard: TIdentityV2Factory["onListIdentityGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionIdentityActions.Read, subject: OrgPermissionSubjects.Identity });

    return () => true;
  };

  const onGetIdentityByIdGuard: TIdentityV2Factory["onGetIdentityByIdGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionIdentityActions.Read, subject: OrgPermissionSubjects.Identity });
  };

  return {
    onCreateIdentityGuard,
    onUpdateIdentityGuard,
    onSetIdentityDisabledGuard,
    onDeleteIdentityGuard,
    onListIdentityGuard,
    onGetIdentityByIdGuard,
    getScopeField
  };
};
