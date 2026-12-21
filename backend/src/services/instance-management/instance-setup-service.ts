import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { InstanceSetupPlan, TInstanceSetupService } from "@app/domains/platform/instance-management/ce/module";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgServiceFactory } from "@app/services/org/org-service";

type TInstanceSetupServiceFactoryDep = {
  instanceSetupService: TInstanceSetupService;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: Pick<TOrgDALFactory, "transaction">;
};

export type TInstanceSetupServiceFactory = ReturnType<typeof instanceSetupServiceFactory>;

// Creating an organization still bootstraps its products in legacy code, in the transaction that creates it. So this
// owns the setup transaction and Instance Management owns every rule and step around the org create.
export const instanceSetupServiceFactory = ({
  instanceSetupService,
  orgService,
  orgDAL
}: TInstanceSetupServiceFactoryDep) => {
  const setUp = async ({ plan, client }: { plan: InstanceSetupPlan; client: { ip: string; userAgent: string } }) => {
    const prepared = await instanceSetupService.prepare(plan);

    const { admin, organization, adminIdentity } = await orgDAL.transaction(async (tx) => {
      const setup = instanceSetupService.within(sealKnexTransaction(tx));
      const firstAdmin = await setup.createFirstAdmin(prepared);
      const firstOrganization = await orgService.createOrganization(
        { userId: firstAdmin.id, orgName: plan.organizationName },
        tx
      );
      return {
        admin: firstAdmin,
        organization: firstOrganization,
        adminIdentity: await setup.complete({ plan, organizationId: firstOrganization.id })
      };
    });

    const tokens = await instanceSetupService.finish({
      plan,
      adminUserId: admin.id,
      organizationId: organization.id,
      client
    });
    return { user: admin.toJSON(), organization, adminIdentity, tokens };
  };

  return { setUp };
};
