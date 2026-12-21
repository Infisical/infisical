import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { trustedIpServiceFactory } from "./trusted-ip-service";

const config = { isCloud: true };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => config
}));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const ACTOR = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const createService = ({ cap, used }: { cap: number | null; used: number }) => {
  const tx = { marker: "tx" };
  const trustedIpDAL = {
    countByProjectId: vi.fn().mockResolvedValue(used),
    create: vi.fn().mockImplementation((data: Record<string, unknown>) => ({ id: "ip-1", ...data })),
    transaction: vi.fn().mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx))
  };
  const service = trustedIpServiceFactory({
    trustedIpDAL,
    projectPermissionService: {
      getProjectPermission: vi.fn().mockResolvedValue({ assert: vi.fn() })
    },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, {
      ipAllowlisting: true,
      platformTrustedIpsPerProjectLimit: cap
    }),
    projectDAL: { findById: vi.fn().mockResolvedValue({ id: PROJECT_ID, orgId: ORG_ID }) }
  } as unknown as Parameters<typeof trustedIpServiceFactory>[0]);
  return { service, trustedIpDAL, tx };
};

const addIp = (service: ReturnType<typeof createService>["service"]) =>
  service.addProjectIp({
    projectId: PROJECT_ID,
    actor: ACTOR,
    ipAddress: "10.0.0.0/8",
    comment: "",
    isActive: true
  } as Parameters<typeof service.addProjectIp>[0]);

describe("addProjectIp resource limit", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("refuses an entry past the cap", async () => {
    const { service, trustedIpDAL } = createService({ cap: 5, used: 5 });

    await expect(addIp(service)).rejects.toThrow(BadRequestError);
    await expect(addIp(service)).rejects.toThrow("This project already has the maximum of 5 trusted IP entries.");
    expect(trustedIpDAL.create).not.toHaveBeenCalled();
  });

  test("allows an entry that lands on the cap, counting on the primary", async () => {
    const { service, trustedIpDAL, tx } = createService({ cap: 5, used: 4 });

    await expect(addIp(service)).resolves.toBeDefined();
    expect(trustedIpDAL.countByProjectId).toHaveBeenCalledWith(PROJECT_ID, tx);
    expect(trustedIpDAL.create).toHaveBeenCalled();
  });

  test("does not count when the plan has no cap", async () => {
    const { service, trustedIpDAL } = createService({ cap: null, used: 1000 });

    await expect(addIp(service)).resolves.toBeDefined();
    expect(trustedIpDAL.countByProjectId).not.toHaveBeenCalled();
  });
});
