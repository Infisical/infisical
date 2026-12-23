import { OrgMembershipRole } from "@app/db/schemas";
import { TTransaction } from "@app/domains/lib/transactions";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { AccessTokenPolicy, Identity, TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TCredentialService,
  TServerAdminService,
  TSessionIssuanceService,
  TUserTokens,
  User
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { InstanceSetupPlan } from "../../models/instance-setup-plan";
import { SetupToken } from "../../models/setup-token";

export type TPreparedSetup = { plan: InstanceSetupPlan; hashedPassword: string };

export type TInstanceAdminIdentity = { identity: Identity; accessToken: string };

// Sets up a fresh instance: first admin, first org and, for bootstrap, an admin machine identity. Org create is still
// legacy code, so the legacy caller owns the transaction: prepare first, within(tx) around its org create, finish
// after the commit.
export type TInstanceSetupService = {
  // Runs the checks and hashes the password before anything is written.
  prepare(plan: InstanceSetupPlan): Promise<TPreparedSetup>;
  within(tx: TTransaction): TInstanceSetupTransaction;
  // Syncs the seat, refreshes the other pods and binds the license.
  finish(input: { organizationId: string }): Promise<void>;
  signAdminIn(input: { adminUserId: string; client: { ip: string; userAgent: string } }): Promise<TUserTokens>;
};

export type TInstanceSetupTransaction = {
  // Claims setup first, so a concurrent one waits and then gets refused.
  createFirstAdmin(prepared: TPreparedSetup): Promise<User>;
  // Marks the instance set up.
  complete(): Promise<void>;
  // Same, and creates the admin machine identity with a token that never expires.
  completeWithAdminIdentity(input: { organizationId: string }): Promise<TInstanceAdminIdentity>;
};

export class InstanceSetupService implements TInstanceSetupService {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly serverAdminService: TServerAdminService,
    private readonly credentialService: TCredentialService,
    private readonly sessionIssuanceService: TSessionIssuanceService,
    private readonly identityService: TIdentityService,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly licenseService: TLicenseService,
    private readonly setupToken: SetupToken,
    private readonly isCloud: boolean
  ) {}

  async prepare(plan: InstanceSetupPlan): Promise<TPreparedSetup> {
    await this.assertNotSetUp(plan);
    this.setupToken.assertMatches(plan.setupToken);
    if (await this.serverAdminService.isAddressTaken({ address: plan.email, matchOn: plan.duplicateMatch })) {
      throw plan.duplicateAccount();
    }

    const hashedPassword = await this.credentialService.hashNewPassword(plan.password, {
      checkBreach: plan.checksBreachedPassword
    });
    // The breach lookup can take seconds, so another setup may have finished meanwhile.
    if (plan.checksBreachedPassword) await this.assertNotSetUp(plan);
    return { plan, hashedPassword };
  }

  within(tx: TTransaction): TInstanceSetupTransaction {
    const instanceConfig = this.instanceConfigService.within(tx);
    // Self-hosted closes signup after setup. The admin can reopen it.
    const closeSignUp = !this.isCloud;
    return {
      createFirstAdmin: async ({ plan, hashedPassword }) => {
        await instanceConfig.claimSetup();
        return this.serverAdminService.within(tx).createFirstAdmin({
          email: plan.email,
          firstName: plan.firstName,
          lastName: plan.lastName,
          hashedPassword,
          withKeyPlaceholder: plan.needsKeyPlaceholder
        });
      },
      complete: () => instanceConfig.completeSetup({ closeSignUp }),
      completeWithAdminIdentity: async ({ organizationId }) => {
        const adminIdentity = await this.createAdminIdentity(tx, organizationId);
        await instanceConfig.completeSetup({ closeSignUp, adminIdentityId: adminIdentity.identity.id });
        return adminIdentity;
      }
    };
  }

  async finish({ organizationId }: { organizationId: string }): Promise<void> {
    await this.usageMeteringService.syncSeats(organizationId);
    this.usageMeteringService.emit(organizationId, Meter.PamIdentities);
    await this.instanceConfigService.refreshSharedCopy();
    // Not awaited: a slow License Server must not hold up setup.
    void this.licenseService.bindInstanceLicense();
  }

  signAdminIn({
    adminUserId,
    client
  }: {
    adminUserId: string;
    client: { ip: string; userAgent: string };
  }): Promise<TUserTokens> {
    return this.sessionIssuanceService.issueUserTokens({
      userId: adminUserId,
      authMethod: AuthMethod.EMAIL,
      ip: client.ip,
      userAgent: client.userAgent,
      organizationId: undefined
    });
  }

  private async assertNotSetUp(plan: InstanceSetupPlan): Promise<void> {
    const { initialized } = await this.instanceConfigService.getSettings();
    if (initialized) throw plan.alreadySetUp();
  }

  private async createAdminIdentity(tx: TTransaction, organizationId: string): Promise<TInstanceAdminIdentity> {
    const machineIdentities = this.identityService.within(tx);
    const identity = await machineIdentities.createIdentity({
      name: "Instance Admin Identity",
      orgId: organizationId
    });
    await this.orgUserMembershipService.within(tx).addMember({
      orgId: organizationId,
      actor: Actor.identity(identity.id),
      roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
      customRoleIds: new Map()
    });
    const { accessToken } = await machineIdentities.attachTokenAuth({
      identity,
      policy: AccessTokenPolicy.nonExpiring(),
      tokenName: "Instance Admin Token",
      orgId: organizationId,
      rootOrgId: organizationId,
      parentOrgId: organizationId
    });
    return { identity, accessToken };
  }
}
