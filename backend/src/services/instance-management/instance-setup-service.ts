import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type {
  InstanceSetupPlan,
  TInstanceSetupService,
  TInstanceSetupTransaction
} from "@app/domains/platform/instance-management/ce/module";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgServiceFactory } from "@app/services/org/org-service";

type TInstanceSetupServiceFactoryDep = {
  instanceSetupService: TInstanceSetupService;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: Pick<TOrgDALFactory, "transaction">;
};

export type TInstanceSetupServiceFactory = ReturnType<typeof instanceSetupServiceFactory>;

// Owns the transaction because org create is still legacy. Instance Management owns the steps around it.
export const instanceSetupServiceFactory = ({
  instanceSetupService,
  orgService,
  orgDAL
}: TInstanceSetupServiceFactoryDep) => {
  const setUp = async <T>(
    plan: InstanceSetupPlan,
    complete: (setup: TInstanceSetupTransaction, organizationId: string) => Promise<T>
  ) => {
    const prepared = await instanceSetupService.prepare(plan);

    const result = await orgDAL.transaction(async (tx) => {
      const setup = instanceSetupService.within(sealKnexTransaction(tx));
      const user = await setup.createFirstAdmin(prepared);
      const organization = await orgService.createOrganization({ userId: user.id, orgName: plan.organizationName }, tx);
      return { user, organization, completion: await complete(setup, organization.id) };
    });

    await instanceSetupService.finish({ organizationId: result.organization.id });
    return result;
  };

  const setUpFromConsole = async ({
    plan,
    client
  }: {
    plan: InstanceSetupPlan;
    client: { ip: string; userAgent: string };
  }) => {
    const { user, organization } = await setUp(plan, (setup) => setup.complete());
    const tokens = await instanceSetupService.signAdminIn({ adminUserId: user.id, client });
    return { user, organization, tokens };
  };

  const bootstrap = async ({ plan }: { plan: InstanceSetupPlan }) => {
    const { user, organization, completion } = await setUp(plan, (setup, organizationId) =>
      setup.completeWithAdminIdentity({ organizationId })
    );
    return { user, organization, adminIdentity: completion };
  };

  return { setUpFromConsole, bootstrap };
};
