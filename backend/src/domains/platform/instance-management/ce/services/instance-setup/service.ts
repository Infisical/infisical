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

// Setting a fresh instance up: its first admin, first organization and, for the bootstrap endpoint, an admin machine
// identity. Creating the organization is still legacy code, so the legacy caller owns the transaction: it prepares
// here, creates the admin and completes through within(tx) around its own org create, then finishes after its commit.
export type TInstanceSetupService = {
  // Refuses a setup that cannot go ahead before anything is written, and hashes the password.
  prepare(plan: InstanceSetupPlan): Promise<TPreparedSetup>;
  within(tx: TTransaction): TInstanceSetupTransaction;
  // After the commit: counts the new seat, tells the other pods, binds the license, and signs the admin in when the
  // plan asks for it (null otherwise).
  finish(input: {
    plan: InstanceSetupPlan;
    adminUserId: string;
    organizationId: string;
    client: { ip: string; userAgent: string };
  }): Promise<TUserTokens | null>;
};

export type TInstanceSetupTransaction = {
  // Claims the setup, so a second one running at the same time waits and is then refused, and creates the admin.
  createFirstAdmin(prepared: TPreparedSetup): Promise<User>;
  // Creates the admin machine identity in the new organization when the plan asks for one, and marks the instance
  // set up. Returns the identity with its token, or null.
  complete(input: { plan: InstanceSetupPlan; organizationId: string }): Promise<TInstanceAdminIdentity | null>;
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
      complete: async ({ plan, organizationId }) => {
        const adminIdentity = plan.createsAdminIdentity ? await this.createAdminIdentity(tx, organizationId) : null;
        await instanceConfig.completeSetup({
          // A self-hosted instance belongs to whoever set it up: nobody else signs up unless the admin reopens it.
          closeSignUp: !this.isCloud,
          adminIdentityId: adminIdentity?.identity.id
        });
        return adminIdentity;
      }
    };
  }

  async finish({
    plan,
    adminUserId,
    organizationId,
    client
  }: {
    plan: InstanceSetupPlan;
    adminUserId: string;
    organizationId: string;
    client: { ip: string; userAgent: string };
  }): Promise<TUserTokens | null> {
    await this.usageMeteringService.syncSeats(organizationId);
    this.usageMeteringService.emit(organizationId, Meter.PamIdentities);
    await this.instanceConfigService.refreshSharedCopy();
    // Not awaited: a slow License Server must not hold up setup.
    void this.licenseService.bindInstanceLicense();

    if (!plan.signsAdminIn) return null;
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
