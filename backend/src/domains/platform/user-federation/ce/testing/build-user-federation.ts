import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TRoleService } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { SsoProvider } from "@app/lib/types";

import { TUserFederationStores } from "../services/dependencies";
import { ExternalGroupRoleMappingsService } from "../services/external-group-role-mappings/service";
import { OrgSsoSettingsService } from "../services/org-sso-settings/service";
import { InMemoryExternalGroupRoleMappingLocks } from "./in-memory-external-group-role-mapping-locks";
import { InMemoryExternalGroupRoleMappingStore } from "./in-memory-external-group-role-mapping-store";
import { InMemoryOrgSsoSettingsStore } from "./in-memory-org-sso-settings-store";

// The CE services over in-memory stores. Tests set the org's active SSO methods in `activeMethods` and the plan,
// permission and role lookups on the fakes.
export const buildUserFederation = ({
  roleService = { listRoles: async () => [] }
}: { roleService?: Pick<TRoleService, "listRoles"> } = {}) => {
  const orgSsoSettingsStore = new InMemoryOrgSsoSettingsStore();
  const externalGroupRoleMappingStore = new InMemoryExternalGroupRoleMappingStore();
  const transactionRunner = new InMemoryTransactionRunner<TUserFederationStores>(
    {
      snapshot: () => ({
        settings: orgSsoSettingsStore.snapshot(),
        mappings: externalGroupRoleMappingStore.snapshot()
      }),
      restore: (snapshot) => {
        const { settings, mappings } = snapshot as { settings: unknown; mappings: unknown };
        orgSsoSettingsStore.restore(settings);
        externalGroupRoleMappingStore.restore(mappings);
      }
    },
    (locks) => ({
      orgSsoSettingsStore,
      externalGroupRoleMappingStore,
      externalGroupRoleMappingLocks: new InMemoryExternalGroupRoleMappingLocks(locks),
      locks
    })
  );
  const orgPermissionService = new FakeOrgPermissionService();
  const licenseService = new FakeLicenseService();
  const activeMethods = new Map<string, { method: SsoProvider; lastUsed: Date | null }[]>();
  const ssoMethodDirectory = { listActiveMethods: async (orgId: string) => activeMethods.get(orgId) ?? [] };

  return {
    orgSsoSettingsStore,
    externalGroupRoleMappingStore,
    transactionRunner,
    orgPermissionService,
    licenseService,
    activeMethods,
    orgSsoSettingsService: new OrgSsoSettingsService(
      orgSsoSettingsStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      ssoMethodDirectory
    ),
    externalGroupRoleMappingsService: new ExternalGroupRoleMappingsService(
      externalGroupRoleMappingStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      roleService as TRoleService
    )
  };
};
