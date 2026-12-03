import { authenticator } from "otplib";

import { TUsersInsert } from "@app/db/schemas";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { TOrgMfaSettings } from "@app/domains/platform/organizations/ce/module";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { MfaMethod } from "@app/lib/auth/actor-types";

import { buildUserAccounts } from "./build-user-accounts";

export const ENFORCED_ORG_ID = "22222222-2222-2222-2222-222222222222";

export const orgMfaSettings = (overrides: Partial<TOrgMfaSettings> & Pick<TOrgMfaSettings, "id">): TOrgMfaSettings => ({
  enforceMfa: false,
  allowedMfaMethods: null,
  ssoMfaTrust: "none",
  ...overrides
});

// User Accounts over in-memory stores and a fake Organizations whose MFA settings tests set per org.
export const arrangeMfa = ({ smtp = true }: { smtp?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const organizationsService = new FakeOrganizationsService();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService,
    mfa: { isSmtpConfigured: smtp }
  });

  const addUser = (overrides: Partial<TUsersInsert> = {}) => accounts.userStore.add(overrides);

  const addTotp = async (userId: string) => {
    const factor = await accounts.totpFactorStore.insert({ userId, encryptedSecret: Buffer.from("secret") });
    factor.markVerified();
    await accounts.totpFactorStore.saveVerified(factor);
  };

  const addPasskeys = async (userId: string, count = 1) => {
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        accounts.webAuthnCredentialStore.insert({
          userId,
          credentialId: `credential-${userId}-${index}`,
          publicKey: "public-key",
          counter: 0,
          transports: ["internal"],
          name: `Passkey ${index}`
        })
      )
    );
  };

  // Org settings as the session's org sees them: set for every org of the tree whose root is given.
  const setOrg = (settings: TOrgMfaSettings, orgIds: string[] = [settings.id]) => {
    orgIds.forEach((orgId) => organizationsService.mfaSettings.set(orgId, settings));
  };

  // The root orgs a user belongs to that enforce MFA.
  const setEnforcingOrgs = (userId: string, settings: TOrgMfaSettings[]) => {
    organizationsService.mfaEnforcingOrgs.set(userId, settings);
  };

  return { ...accounts, organizationsService, addUser, addTotp, addPasskeys, setOrg, setEnforcingOrgs };
};

type TScenarioOrg = {
  id: string;
  rootOrgId?: string | null;
  enforceMfa?: boolean;
  allowedMfaMethods?: MfaMethod[] | null;
};

// One user in a world of orgs: every org reports its root's MFA settings, and the user's enforcing orgs are the
// enforcing roots of the orgs they belong to.
export const arrangeMfaScenario = async ({
  userRow = {},
  orgs = [],
  memberOrgIds = [],
  hasTotp = false,
  passkeyCount = 0,
  smtp = true
}: {
  userRow?: Partial<TUsersInsert>;
  orgs?: TScenarioOrg[];
  memberOrgIds?: string[];
  hasTotp?: boolean;
  passkeyCount?: number;
  smtp?: boolean;
} = {}) => {
  const arranged = arrangeMfa({ smtp });
  const user = arranged.addUser({ isMfaEnabled: false, selectedMfaMethod: null, ...userRow });

  const settingsOf = (org: TScenarioOrg) =>
    orgMfaSettings({
      id: org.id,
      enforceMfa: org.enforceMfa ?? false,
      allowedMfaMethods: org.allowedMfaMethods ?? null
    });
  const rootOf = (org: TScenarioOrg) => orgs.find((candidate) => candidate.id === org.rootOrgId) ?? org;
  orgs.forEach((org) => arranged.setOrg(settingsOf(rootOf(org)), [org.id]));

  const enforcing = new Map<string, ReturnType<typeof settingsOf>>();
  memberOrgIds.forEach((orgId) => {
    const org = orgs.find((candidate) => candidate.id === orgId);
    const root = org ? rootOf(org) : undefined;
    if (root?.enforceMfa) enforcing.set(root.id, settingsOf(root));
  });
  arranged.setEnforcingOrgs(user.id, [...enforcing.values()]);

  if (hasTotp) await arranged.addTotp(user.id);
  if (passkeyCount > 0) await arranged.addPasskeys(user.id, passkeyCount);

  return { ...arranged, user };
};

// The current code for the secret in an otpauth URL, as the user's authenticator app would show it.
export const totpCodeFromUrl = (otpUrl: string) =>
  authenticator.generate(new URL(otpUrl).searchParams.get("secret") as string);

export const MFA_METHODS = MfaMethod;
