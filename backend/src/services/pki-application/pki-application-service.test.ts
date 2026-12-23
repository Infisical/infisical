import { beforeEach, describe, expect, test, vi } from "vitest";

import { TMemberships } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { pkiApplicationServiceFactory } from "./pki-application-service";

const PROJECT_ID = "project-id";
const JOINED_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

const actor = actorContext({ principal: userPrincipal({ id: "user-id" }), org: actorOrg({ id: "org-id" }) });

const application = (id: string) => ({
  id,
  projectId: PROJECT_ID,
  name: `app-${id.slice(0, 4)}`,
  description: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  profileCount: 0,
  memberCount: 1,
  certificateCount: 0
});

const setup = ({ isAdmin, isDelegated = false }: { isAdmin: boolean; isDelegated?: boolean }) => {
  const findByProjectId = vi.fn(async (_projectId: string, options: { applicationIds?: string[] }) =>
    [JOINED_ID, OTHER_ID]
      .filter((id) => !options.applicationIds || options.applicationIds.includes(id))
      .map(application)
  );
  const countByProjectId = vi.fn(
    async (_projectId: string, _search?: string, _tx?: unknown, applicationIds?: string[]) =>
      applicationIds ? applicationIds.length : 2
  );
  const findResourceMembershipsForActor = vi.fn(async () => [{ scopeResourceId: JOINED_ID } as TMemberships]);

  const service = pkiApplicationServiceFactory({
    pkiApplicationDAL: { findByProjectId, countByProjectId },
    membershipDAL: { findResourceMembershipsForActor },
    projectPermissionService: {
      getProjectPermission: vi.fn(async () => ({
        assert: vi.fn(),
        hasRole: vi.fn(() => isAdmin && !isDelegated),
        grants: { hasActiveRole: vi.fn(() => isAdmin) }
      }))
    }
  } as unknown as Parameters<typeof pkiApplicationServiceFactory>[0]);

  return { service, findByProjectId };
};

describe("listApplications membership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("an admin sees every application, each flagged by whether they are a member", async () => {
    const { service } = setup({ isAdmin: true });

    const result = await service.listApplications({ projectId: PROJECT_ID, actor });

    expect(result.total).toBe(2);
    expect(result.applications.map(({ id, isMember }) => ({ id, isMember }))).toEqual([
      { id: JOINED_ID, isMember: true },
      { id: OTHER_ID, isMember: false }
    ]);
  });

  test("an admin using a delegated OAuth token sees every application too", async () => {
    const { service } = setup({ isAdmin: true, isDelegated: true });

    const result = await service.listApplications({ projectId: PROJECT_ID, actor });

    expect(result.total).toBe(2);
  });

  test("an admin asking for their applications only gets the ones they are a member of", async () => {
    const { service, findByProjectId } = setup({ isAdmin: true });

    const result = await service.listApplications({ projectId: PROJECT_ID, actor, isMember: true });

    expect(findByProjectId).toHaveBeenCalledWith(PROJECT_ID, expect.objectContaining({ applicationIds: [JOINED_ID] }));
    expect(result.total).toBe(1);
    expect(result.applications.map(({ id, isMember }) => ({ id, isMember }))).toEqual([
      { id: JOINED_ID, isMember: true }
    ]);
  });

  test("a non-admin only sees applications they are a member of, all flagged as joined", async () => {
    const { service } = setup({ isAdmin: false });

    const result = await service.listApplications({ projectId: PROJECT_ID, actor });

    expect(result.total).toBe(1);
    expect(result.applications.map(({ id, isMember }) => ({ id, isMember }))).toEqual([
      { id: JOINED_ID, isMember: true }
    ]);
  });
});

describe("getApplicationPermissions", () => {
  test("reads the caller's memberships from the primary so a join is seen straight away", async () => {
    const getApplicationPermission = vi.fn(async () => ({ assert: vi.fn(), rules: [], memberships: [] }));
    const service = pkiApplicationServiceFactory({
      pkiApplicationDAL: { findById: vi.fn(async () => application(JOINED_ID)) },
      applicationPermissionService: { getApplicationPermission }
    } as unknown as Parameters<typeof pkiApplicationServiceFactory>[0]);

    await service.getApplicationPermissions({ applicationId: JOINED_ID, projectId: PROJECT_ID, actor });

    expect(getApplicationPermission).toHaveBeenCalledWith(
      { actor, projectId: PROJECT_ID, applicationId: JOINED_ID },
      { readFrom: ReadFrom.Primary }
    );
  });
});
