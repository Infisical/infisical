import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";

import { InMemoryPamOrgUsageStore } from "../../testing/in-memory-pam-org-usage-store";
import { TPamRootOrgUsage } from "../dependencies";
import { PamOrgUsageService } from "./service";

const zeroByType = Object.fromEntries(Object.values(PamAccountType).map((type) => [type, 0]));

const rootOrgUsage = (rootOrgId: string): TPamRootOrgUsage => ({
  rootOrgId,
  accounts: 2,
  accountsByType: { [PamAccountType.Postgres]: 2 },
  rotatingAccounts: 1,
  accountsWithSessionsLast30Days: 1,
  usersWithSessionsLast30Days: 1,
  identitiesWithSessionsLast30Days: 0
});

const setup = (rootOrgIds: string[]) => {
  const store = new InMemoryPamOrgUsageStore();
  store.usage = rootOrgIds.map(rootOrgUsage);
  const projectsService = new FakeProjectsService();
  return { projectsService, service: new PamOrgUsageService(store, projectsService) };
};

describe("PamOrgUsageService", () => {
  test("should report every account type, zero where the org has none, with its member counts", async () => {
    // Setup
    const { service, projectsService } = setup(["org-1"]);
    projectsService.countProjectIdentitiesByKind = async () => ({ users: 3, identities: 4 });

    // Action
    const usage = await service.getUsageByRootOrg();

    // Assert
    expect(usage).toEqual([
      {
        ...rootOrgUsage("org-1"),
        accountsByType: { ...zeroByType, [PamAccountType.Postgres]: 2 },
        memberUsers: 3,
        memberIdentities: 4
      }
    ]);
  });

  test("should give each org its own member counts, counting at most five orgs at a time", async () => {
    // Setup
    const rootOrgIds = Array.from({ length: 12 }, (_, i) => `org-${i}`);
    const { service, projectsService } = setup(rootOrgIds);
    let running = 0;
    let mostRunning = 0;
    projectsService.countProjectIdentitiesByKind = (async (_type: unknown, orgId: string) => {
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await Promise.resolve();
      running -= 1;
      return { users: rootOrgIds.indexOf(orgId), identities: 0 };
    }) as FakeProjectsService["countProjectIdentitiesByKind"];

    // Action
    const usage = await service.getUsageByRootOrg();

    // Assert
    expect(usage.map((row) => [row.rootOrgId, row.memberUsers])).toEqual(rootOrgIds.map((id, i) => [id, i]));
    expect(mostRunning).toBe(5);
  });

  test("should give zeros everywhere for an org with no usage", () => {
    // Setup
    const { service } = setup([]);

    // Action
    const empty = service.getEmptyUsage();

    // Assert
    expect(empty).toEqual({
      accounts: 0,
      accountsByType: zeroByType,
      rotatingAccounts: 0,
      accountsWithSessionsLast30Days: 0,
      usersWithSessionsLast30Days: 0,
      identitiesWithSessionsLast30Days: 0,
      memberUsers: 0,
      memberIdentities: 0
    });
  });
});
