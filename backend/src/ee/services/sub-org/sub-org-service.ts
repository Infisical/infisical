import type { TSubOrgService } from "@app/domains/domains";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { bootstrapPamProject } from "@app/ee/services/pam-project/pam-project-bootstrap";
import { bootstrapSecretScanningProject } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-project-bootstrap";
import { ActorType } from "@app/lib/auth/actor-types";
import { bootstrapCertManagerProject } from "@app/services/cert-manager-instance/cert-manager-project-bootstrap";
import { TCertificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgDeletionServiceFactory } from "@app/services/org/org-deletion-service";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TCreateSubOrgDTO, TDeleteSubOrgDTO } from "./sub-org-types";

type TSubOrgServiceFactoryDep = {
  subOrgService: Pick<TSubOrgService, "authorizeCreate" | "authorizeDelete" | "within">;
  orgDAL: Pick<TOrgDALFactory, "transaction">;
  orgDeletionService: Pick<TOrgDeletionServiceFactory, "deleteOrganization">;
  usageMeteringService: TUsageMeteringService;
  membershipDAL: Pick<TMembershipDALFactory, "create">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "create">;
  projectDAL: Pick<TProjectDALFactory, "create" | "findOne">;
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "create">;
};

export type TSubOrgServiceFactory = ReturnType<typeof subOrgServiceFactory>;

// Creating and deleting a sub-org: Organizations decides and stores the sub-org; the product bootstraps (Cert Manager,
// PAM, Secret Scanning) still run here in the same transaction, and deletion tears down every domain's rows.
export const subOrgServiceFactory = ({
  subOrgService,
  orgDAL,
  orgDeletionService,
  usageMeteringService,
  membershipDAL,
  membershipRoleDAL,
  projectDAL,
  certificatePolicyDAL
}: TSubOrgServiceFactoryDep) => {
  const createSubOrg = async ({ name, slug, actor }: TCreateSubOrgDTO) => {
    const subOrg = await subOrgService.authorizeCreate({ actor, name, slug });

    const organization = await orgDAL.transaction(async (tx) => {
      const org = await subOrgService.within(sealKnexTransaction(tx)).createSubOrg({ subOrg, actor });
      const admins = {
        orgId: org.id,
        adminUserIds: actor.principal.type === ActorType.USER ? [actor.principal.id] : [],
        adminIdentityIds: actor.principal.type === ActorType.IDENTITY ? [actor.principal.id] : []
      };

      await bootstrapCertManagerProject(
        admins,
        { projectDAL, membershipDAL, membershipRoleDAL, certificatePolicyDAL },
        tx
      );
      await bootstrapPamProject(admins, { projectDAL, membershipDAL, membershipRoleDAL }, tx);
      await bootstrapSecretScanningProject(admins, { projectDAL, membershipDAL, membershipRoleDAL }, tx);

      return org;
    });

    usageMeteringService.emit(organization.id, Meter.PamIdentities);

    return { organization };
  };

  const deleteSubOrg = async ({ subOrgId, actor }: TDeleteSubOrgDTO) => {
    const subOrg = await subOrgService.authorizeDelete({ actor, subOrgId });
    await orgDeletionService.deleteOrganization(subOrgId);
    return { organization: subOrg };
  };

  return { createSubOrg, deleteSubOrg };
};
